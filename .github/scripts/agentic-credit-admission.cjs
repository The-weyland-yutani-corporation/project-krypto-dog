"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { readArchiveFiles } = require("./agentic-receipt.cjs");

const PINNED_COMPILER_VERSION = "v1.2.2";
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_RUNS = 1000;
const MAX_CACHE_SIZE = 524288;
const MAX_USAGE_ARCHIVE_SIZE = 2097152;
const MAX_CACHE_ROWS = 5000;
const USAGE_ARTIFACT = "usage";
const COMPONENT_USAGE_PATHS = Object.freeze({
  agent: Object.freeze(["agent/token_usage.jsonl", "agent_usage.jsonl", "agent_usage.json"]),
  detection: Object.freeze(["detection/token_usage.jsonl", "detection_usage.jsonl"]),
});
const ALLOWED_USAGE_PATHS = new Set([
  "aw_info.json",
  ...COMPONENT_USAGE_PATHS.agent,
  ...COMPONENT_USAGE_PATHS.detection,
]);
const OUTSTANDING = ["queued", "in_progress", "waiting", "pending", "requested"];
const CONCLUSIONS = ["success", "failure", "cancelled", "timed_out", "action_required", "neutral", "skipped", "stale", "startup_failure"];
const NUMERIC_USAGE_FIELDS = Object.freeze([
  "ai_credits_this_response",
  "ai_credits_total",
  "ai_credits",
  "aiCredits",
  "aic",
]);

function readWorkflowCreditLimits(workflow) {
  if (typeof workflow !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*\.lock\.yml$/.test(workflow)) {
    throw new Error("Credit admission requires an exact agentic workflow filename.");
  }
  const source = path.join(__dirname, "..", "workflows", workflow.replace(/\.lock\.yml$/, ".md"));
  if (fs.statSync(source).size > 262144) throw new Error("Workflow credit policy is oversized.");
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(fs.readFileSync(source, "utf8"))?.[1];
  if (!frontmatter) throw new Error("Workflow credit policy frontmatter is missing.");
  const limit = (key) => {
    const lines = frontmatter.split(/\r?\n/).filter((line) => line.startsWith(`${key}:`));
    const value = lines.length === 1 && new RegExp(`^${key}:\\s+([1-9][0-9]*)\\s*$`).exec(lines[0])?.[1];
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`Invalid ${key} for ${workflow}.`);
    return number;
  };
  return { perRun: limit("max-ai-credits"), perDay: limit("max-daily-ai-credits") };
}

function readWorkflowJobNames(workflow) {
  const filename = path.join(__dirname, "..", "workflows", workflow);
  if (fs.statSync(filename).size > 1048576) throw new Error("Workflow credit evidence contract is oversized.");
  const text = fs.readFileSync(filename, "utf8");
  const metadata = JSON.parse(/^# gh-aw-metadata: (.+)$/m.exec(text)?.[1] || "null");
  const section = text.split(/^jobs:\r?$/m);
  if (metadata?.compiler_version !== PINNED_COMPILER_VERSION || metadata.agent_id !== "copilot" || section.length !== 2) {
    throw new Error("Unsupported pinned workflow credit evidence contract.");
  }
  const matches = [...section[1].matchAll(/^  ([a-z][a-z0-9_-]*):\r?$/gm)];
  const names = matches.map((match) => match[1]);
  const modelJobs = [];
  for (let index = 0; index < matches.length; index += 1) {
    const jobKey = names[index];
    const body = section[1].slice(matches[index].index, matches[index + 1]?.index);
    if (/^    (?:strategy|uses):/m.test(body)) {
      throw new Error("Credit evidence requires unambiguous native job names.");
    }
    const explicitNames = [...body.matchAll(/^    name:\s*(.+?)\s*\r?$/gm)];
    if (explicitNames.length > 1 || (explicitNames.length === 1 && explicitNames[0][1] !== jobKey)) {
      throw new Error("Credit evidence requires unambiguous native job names.");
    }
    if (/^      copilot-requests: write(?:\s+#.*)?\r?$/m.test(body)) modelJobs.push(jobKey);
  }
  if (!names.includes("conclusion") || names.length > 100 || new Set(names).size !== names.length ||
      modelJobs.sort().join(",") !== "agent,detection") {
    throw new Error("Unsupported pinned workflow credit job inventory.");
  }
  return names;
}

function runTime(value) {
  const time = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) throw new Error("Credit admission requires valid native run timestamps.");
  return time;
}

function validateRun(run, workflow, repository) {
  if (!run || !Number.isSafeInteger(run.id) || run.id <= 0 ||
      !Number.isSafeInteger(run.workflow_id) || run.workflow_id <= 0 ||
      !Number.isSafeInteger(run.run_attempt) || run.run_attempt <= 0 ||
      run.path !== `.github/workflows/${workflow}` ||
      run.repository?.full_name?.toLowerCase() !== repository.toLowerCase() ||
      !Number.isSafeInteger(run.repository.id) || run.repository.id <= 0 ||
      !Number.isSafeInteger(run.head_repository?.id) || run.head_repository.id <= 0 ||
      !/^[a-f0-9]{40}$/.test(run.head_sha) ||
      typeof run.status !== "string" ||
      !["completed", ...OUTSTANDING].includes(run.status) ||
      (run.status === "completed" && !CONCLUSIONS.includes(run.conclusion)) ||
      runTime(run.updated_at) < runTime(run.created_at)) {
    throw new Error("Credit history contains an invalid or foreign workflow run.");
  }
}

function responseRuns(response, pageSize) {
  const data = response?.data;
  if (!data || !Number.isSafeInteger(data.total_count) || data.total_count < 0 ||
      !Array.isArray(data.workflow_runs) || data.workflow_runs.length > pageSize ||
      data.workflow_runs.length > data.total_count ||
      (data.total_count === 0) !== (data.workflow_runs.length === 0)) {
    throw new Error("Native credit history response is incomplete.");
  }
  return data;
}

async function recentRuns({ github, owner, repo, workflow, now }) {
  const runs = [];
  const ids = new Set();
  let total;
  let previousTime = Infinity;
  let workflowId;
  let repositoryId;
  for (let page = 1; page <= MAX_RUNS / 100; page += 1) {
    const data = responseRuns(await github.rest.actions.listWorkflowRuns({
      owner, repo, workflow_id: workflow, per_page: 100, page,
      created: `>=${new Date(now - WINDOW_MS).toISOString()}`,
    }), 100);
    if (data.total_count > MAX_RUNS || (total !== undefined && total !== data.total_count)) {
      throw new Error("Native credit history exceeded its bound or changed during pagination.");
    }
    total = data.total_count;
    for (const run of data.workflow_runs) {
      validateRun(run, workflow, `${owner}/${repo}`);
      if (workflowId !== undefined && workflowId !== run.workflow_id) {
        throw new Error("Native credit history mixes workflow identities.");
      }
      if (repositoryId !== undefined && repositoryId !== run.repository.id) {
        throw new Error("Native credit history mixes repository identities.");
      }
      workflowId = run.workflow_id;
      repositoryId = run.repository.id;
      const created = runTime(run.created_at);
      if (ids.has(run.id) || created > previousTime) throw new Error("Native credit history ordering is ambiguous.");
      ids.add(run.id);
      previousTime = created;
      if (created >= now - WINDOW_MS) runs.push(run);
    }
    if (ids.size === total) return runs;
    if (data.workflow_runs.length < 100) throw new Error("Native credit history pagination is incomplete.");
  }
  throw new Error("Native credit history exceeded its pagination bound.");
}

function parseCreditCache(text) {
  const rows = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  if (rows.length > MAX_CACHE_ROWS) throw new Error("Native credit cache exceeds its row bound.");
  const entries = new Map();
  for (const row of rows) {
    const entry = JSON.parse(row);
    if (!entry || Array.isArray(entry) ||
        Object.keys(entry).sort().join(",") !== "aic,run_id,timestamp" ||
        !Number.isSafeInteger(entry.run_id) || entry.run_id <= 0 ||
        typeof entry.aic !== "number" || !Number.isFinite(entry.aic) ||
        entry.aic < 0 || entry.aic > Number.MAX_SAFE_INTEGER || entries.has(entry.run_id)) {
      throw new Error("Native credit cache has an invalid or duplicate entry.");
    }
    runTime(entry.timestamp);
    entries.set(entry.run_id, entry);
  }
  return entries;
}

function usageForRuns(entries, runs) {
  return runs.map((run) => {
    const entry = entries.get(run.id);
    if (run.run_attempt !== 1 || !entry ||
        runTime(entry.timestamp) < runTime(run.created_at) ||
        runTime(entry.timestamp) > runTime(run.updated_at)) {
      throw new Error("Native credit cache cannot prove complete current-attempt usage.");
    }
    return { id: run.id, createdAt: run.created_at, credits: entry.aic };
  });
}

function readCreditCache(text, runs) {
  return usageForRuns(parseCreditCache(text), runs);
}

async function loadRunJobs({ github, owner, repo, run, jobNames }) {
  const response = await github.rest.actions.listJobsForWorkflowRunAttempt({
    owner, repo, run_id: run.id, attempt_number: run.run_attempt, per_page: 100, page: 1,
  });
  const data = response?.data;
  if (!data || !Array.isArray(data.jobs) || data.total_count !== jobNames.length ||
      data.jobs.length !== data.total_count) {
    throw new Error("Native credit job inventory is incomplete.");
  }
  const jobs = new Map();
  const ids = new Set();
  for (const job of data.jobs) {
    if (!job || !Number.isSafeInteger(job.id) || job.id <= 0 || ids.has(job.id) ||
        !jobNames.includes(job.name) || jobs.has(job.name) ||
        job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== run.head_sha ||
        job.status !== "completed" || !CONCLUSIONS.includes(job.conclusion) ||
        !Array.isArray(job.steps) || job.steps.length > 256 ||
        (job.conclusion === "skipped" && job.steps.length !== 0)) {
      throw new Error("Native credit jobs are ambiguous or bound to another run/attempt.");
    }
    const steps = new Set();
    for (const step of job.steps) {
      if (!step || !Number.isSafeInteger(step.number) || step.number <= 0 || steps.has(step.number) ||
          typeof step.name !== "string" || !step.name || step.status !== "completed" ||
          !CONCLUSIONS.includes(step.conclusion)) {
        throw new Error("Native credit step evidence is incomplete or ambiguous.");
      }
      steps.add(step.number);
    }
    ids.add(job.id);
    jobs.set(job.name, job);
  }
  return jobs;
}

function parseNonNegativeCredit(value, fieldName) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
      throw new Error(`Invalid numeric daily AIC field: ${fieldName}`);
    }
    return value;
  }
  if (typeof value === "string" && /^\s*(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/.test(value)) {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= Number.MAX_SAFE_INTEGER) return parsed;
  }
  throw new Error(`Invalid numeric daily AIC field: ${fieldName}`);
}

function validateRecordCreditFields(record) {
  for (const field of NUMERIC_USAGE_FIELDS) {
    if (Object.hasOwn(record, field)) parseNonNegativeCredit(record[field], field);
  }
}

function sumUsageRecords(text) {
  const rows = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (rows.length === 0) throw new Error("Native credit usage archive has no complete AIC observations.");
  if (rows.length > MAX_CACHE_ROWS) throw new Error("Native credit usage exceeds its row bound.");
  let total = 0;
  let observations = 0;
  const requestRecords = new Map();
  for (const row of rows) {
    const parsed = JSON.parse(row);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Native credit usage contains an invalid record.");
    }
    const usage = parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
      ? parsed.usage
      : null;
    validateRecordCreditFields(parsed);
    if (usage) validateRecordCreditFields(usage);
    if (typeof parsed.request_id === "string" && parsed.request_id) {
      const key = `${parsed.event || "token_usage"}:${parsed.request_id}`;
      if (requestRecords.has(key)) {
        if (requestRecords.get(key) !== row) {
          throw new Error("Native credit usage records contain conflicting entries.");
        }
        continue;
      }
      requestRecords.set(key, row);
    }
    if (Object.hasOwn(parsed, "ai_credits_this_response")) {
      total += parseNonNegativeCredit(parsed.ai_credits_this_response, "ai_credits_this_response");
      observations += 1;
      continue;
    }
    let matched = false;
    for (const key of ["ai_credits", "aiCredits", "aic"]) {
      const candidate = usage && Object.hasOwn(usage, key) ? usage[key]
        : Object.hasOwn(parsed, key) ? parsed[key] : undefined;
      if (candidate !== undefined) {
        total += parseNonNegativeCredit(candidate, key);
        observations += 1;
        matched = true;
        break;
      }
    }
    if (!matched) continue;
  }
  if (observations === 0 || !Number.isFinite(total) || total > Number.MAX_SAFE_INTEGER) {
    throw new Error("Native credit usage archive has no complete AIC observations.");
  }
  return total;
}

function resolveSuccessfulStep(job, name, run) {
  const matching = job.steps.filter((step) => step.name === name);
  const step = matching[0];
  if (matching.length !== 1 || step.conclusion !== "success" ||
      runTime(step.started_at) < runTime(run.created_at) ||
      runTime(step.completed_at) < runTime(step.started_at) ||
      runTime(step.completed_at) > runTime(run.updated_at)) {
    return null;
  }
  return step;
}

function successfulStep(job, name, run) {
  const step = resolveSuccessfulStep(job, name, run);
  if (!step) throw new Error(`Native credit evidence requires a successful ${name} step.`);
  return step;
}

function resolveUsageUploadStep(conclusion, run) {
  const primary = resolveSuccessfulStep(conclusion, "Upload usage artifact", run);
  if (primary) return primary;
  const primaryFailed = conclusion.steps.filter((step) => step.name === "Upload usage artifact");
  const retry = resolveSuccessfulStep(conclusion, "Retry upload usage artifact", run);
  if (primaryFailed.length === 1 && primaryFailed[0].conclusion === "failure" && retry) return retry;
  throw new Error("Native credit evidence requires a successful Upload usage artifact step.");
}

async function loadRunCredit({ github, owner, repo, run, jobNames }) {
  // Prior rerun attempts are not covered by a single attempt's usage archive.
  if (run.run_attempt !== 1) throw new Error("Native credit usage cannot prove complete current-attempt usage.");
  const jobs = await loadRunJobs({ github, owner, repo, run, jobNames });
  const agentJob = jobs.get("agent");
  const detectionJob = jobs.get("detection");
  const agentSkipped = agentJob.conclusion === "skipped";
  const detectionSkipped = detectionJob.conclusion === "skipped";
  const noExecution = agentSkipped && detectionSkipped;
  const response = await github.rest.actions.listWorkflowRunArtifacts({
    owner, repo, run_id: run.id, per_page: 100, page: 1,
  });
  const data = response?.data;
  if (!data || !Array.isArray(data.artifacts) || !Number.isSafeInteger(data.total_count) ||
      data.total_count !== data.artifacts.length || data.total_count > 100) {
    throw new Error("Native credit artifact inventory is incomplete.");
  }
  if (noExecution && data.artifacts.some((artifact) => ["agent", "detection"].includes(artifact.name))) {
    throw new Error("Native credit artifacts conflict with native non-execution evidence.");
  }
  const matching = data.artifacts.filter((artifact) => artifact.name === USAGE_ARTIFACT);
  if (matching.length === 0 && noExecution) return { id: run.id, createdAt: run.created_at, credits: 0 };
  if (matching.length !== 1) throw new Error("A unique own-run native usage artifact is required.");
  const artifact = matching[0];
  if (artifact.expired !== false || !Number.isSafeInteger(artifact.id) || artifact.id <= 0 ||
      !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0 ||
      artifact.size_in_bytes > MAX_USAGE_ARCHIVE_SIZE || artifact.workflow_run?.id !== run.id ||
      artifact.workflow_run.repository_id !== run.repository.id ||
      artifact.workflow_run.head_repository_id !== run.head_repository.id ||
      artifact.workflow_run.head_sha !== run.head_sha ||
      !/^sha256:[a-f0-9]{64}$/.test(artifact.digest) ||
      runTime(artifact.created_at) < runTime(run.created_at) ||
      runTime(artifact.updated_at) < runTime(artifact.created_at) ||
      runTime(artifact.updated_at) > runTime(run.updated_at)) {
    throw new Error("Native credit usage artifact is expired, oversized or bound to another run.");
  }
  const conclusion = jobs.get("conclusion");
  successfulStep(conclusion, "Collect usage artifact files", run);
  const upload = resolveUsageUploadStep(conclusion, run);
  if (!agentSkipped) {
    successfulStep(agentJob, "Parse token usage for step summary", run);
    const uploadedAgent = resolveSuccessfulStep(agentJob, "Upload agent artifacts", run) ||
      resolveSuccessfulStep(agentJob, "Upload agent output fallback artifact", run);
    if (!uploadedAgent) {
      throw new Error("Native credit evidence requires a successful Upload agent artifacts step.");
    }
    successfulStep(conclusion, "Download agent output artifact", run);
  }
  if (!detectionSkipped) {
    successfulStep(detectionJob, "Parse threat detection token usage for step summary", run);
  }
  if (runTime(artifact.created_at) < runTime(upload.started_at) ||
      runTime(artifact.updated_at) > runTime(upload.completed_at) + 999) {
    throw new Error("Native credit usage artifact is not bound to its upload step.");
  }
  let download;
  try {
    download = await github.rest.actions.downloadArtifact({
      owner, repo, artifact_id: artifact.id, archive_format: "zip",
    });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? ` (HTTP ${error.status})` : "";
    // Artifact transport errors may contain a signed download URL.
    throw new Error(`Native credit usage download failed${status}; no dispatch is admitted.`);
  }
  const archive = Buffer.from(download.data);
  if (archive.length !== artifact.size_in_bytes || archive.length > MAX_USAGE_ARCHIVE_SIZE ||
      `sha256:${createHash("sha256").update(archive).digest("hex")}` !== artifact.digest) {
    throw new Error("Native credit usage archive digest or size does not match its immutable artifact.");
  }
  const files = readArchiveFiles(archive, ALLOWED_USAGE_PATHS, {
    maxArchiveSize: MAX_USAGE_ARCHIVE_SIZE,
    maxFileSize: MAX_CACHE_SIZE,
  });
  if (files.has("aw_info.json")) {
    const info = JSON.parse(files.get("aw_info.json"));
    if (!info || typeof info !== "object" || Array.isArray(info) ||
        (info.run_id !== undefined && Number(info.run_id) !== run.id)) {
      throw new Error("Native credit usage archive metadata does not match its run.");
    }
  }
  const firstPresent = (candidates) => candidates.find((candidate) => files.has(candidate));
  const agentFile = firstPresent(COMPONENT_USAGE_PATHS.agent);
  const detectionFile = firstPresent(COMPONENT_USAGE_PATHS.detection);
  if (noExecution) {
    if (agentFile || detectionFile) {
      throw new Error("Native credit usage conflicts with native non-execution evidence.");
    }
    return { id: run.id, createdAt: run.created_at, credits: 0 };
  }
  let credits = 0;
  if (!agentSkipped) {
    if (!agentFile) throw new Error("Native credit usage archive is missing agent component evidence.");
    const agentCredits = sumUsageRecords(files.get(agentFile));
    if (agentCredits <= 0) {
      throw new Error("Native credit usage conflicts with its producer or native execution evidence.");
    }
    credits += agentCredits;
  } else if (agentFile) {
    throw new Error("Native credit usage conflicts with skipped agent job.");
  }
  if (!detectionSkipped) {
    if (!detectionFile) throw new Error("Native credit usage archive is missing detection component evidence.");
    credits += sumUsageRecords(files.get(detectionFile));
  } else if (detectionFile) {
    throw new Error("Native credit usage conflicts with skipped detection job.");
  }
  if (!Number.isFinite(credits) || credits <= 0 || credits > Number.MAX_SAFE_INTEGER) {
    throw new Error("Native credit usage conflicts with its producer or native execution evidence.");
  }
  return { id: run.id, createdAt: run.created_at, credits };
}

function sameRun(left, right) {
  return ["id", "workflow_id", "run_attempt", "head_sha", "status", "conclusion", "created_at", "updated_at"]
    .every((key) => left[key] === right[key]) &&
    left.repository.id === right.repository.id && left.head_repository.id === right.head_repository.id;
}

function budgetDecision(usage, limits) {
  const total = usage.reduce((sum, run) => sum + run.credits, 0);
  if (!Number.isFinite(total) || total > Number.MAX_SAFE_INTEGER) throw new Error("Native credit total is invalid.");
  let remaining = total;
  let retryAfter = null;
  if (total > limits.perDay) {
    for (const run of [...usage].sort((left, right) => runTime(left.createdAt) - runTime(right.createdAt))) {
      remaining -= run.credits;
      if (remaining <= limits.perDay) {
        retryAfter = new Date(runTime(run.createdAt) + WINDOW_MS + 1).toISOString();
        break;
      }
    }
  }
  return {
    allowed: total <= limits.perDay,
    reason: total <= limits.perDay ? "within-recorded-budget" : "rolling-credit-limit",
    total, limit: limits.perDay, retryAfter,
  };
}

async function inspectCreditAdmission({ github, owner, repo, workflow, now }) {
  const limits = readWorkflowCreditLimits(workflow);
  const jobNames = readWorkflowJobNames(workflow);
  const runs = await recentRuns({ github, owner, repo, workflow, now });
  if (runs.some((run) => run.status !== "completed" || runTime(run.created_at) > now)) {
    return { allowed: false, reason: "usage-pending", retryAfter: null };
  }
  const usage = [];
  for (const run of runs) {
    usage.push(await loadRunCredit({ github, owner, repo, run, jobNames }));
  }
  const decision = budgetDecision(usage, limits);
  if (!decision.allowed) return decision;

  const refreshed = await recentRuns({ github, owner, repo, workflow, now });
  if (refreshed.length !== runs.length || refreshed.some((run, index) => !sameRun(run, runs[index]))) {
    return { ...decision, allowed: false, reason: "credit-history-changed", retryAfter: null };
  }
  // Old queued runs are not in the creation-time window but can still start.
  for (const status of OUTSTANDING) {
    const data = responseRuns(await github.rest.actions.listWorkflowRuns({
      owner, repo, workflow_id: workflow, status, per_page: 1,
    }), 1);
    if (data.total_count > 0) {
      validateRun(data.workflow_runs[0], workflow, `${owner}/${repo}`);
      return { ...decision, allowed: false, reason: "usage-pending", retryAfter: null };
    }
  }
  const latest = responseRuns(await github.rest.actions.listWorkflowRuns({
    owner, repo, workflow_id: workflow, per_page: 1,
  }), 1).workflow_runs[0];
  if (latest) {
    validateRun(latest, workflow, `${owner}/${repo}`);
    if (latest.status !== "completed") {
      return { ...decision, allowed: false, reason: "usage-pending", retryAfter: null };
    }
    const changed = runs[0]
      ? !sameRun(latest, runs[0])
      : runTime(latest.created_at) >= now - WINDOW_MS;
    if (changed) {
      return { ...decision, allowed: false, reason: "credit-history-changed", retryAfter: null };
    }
  } else if (runs.length) {
    throw new Error("Native credit history disappeared before dispatch.");
  }
  return decision;
}

function createCreditAdmission({ github, owner, repo, core, now = new Date().toISOString() }) {
  const time = runTime(now);
  const seen = new Map();
  return async (workflow) => {
    let result;
    if (seen.has(workflow)) {
      const previous = seen.get(workflow);
      result = { ...previous, allowed: false, reason: previous.allowed ? "already-admitted-this-pass" : previous.reason };
    } else {
      // Do not repeat an uncertain read or dispatch within the same controller pass.
      seen.set(workflow, { allowed: false, reason: "credit-admission-unresolved", retryAfter: null });
      result = await inspectCreditAdmission({ github, owner, repo, workflow, now: time });
      seen.set(workflow, result);
    }
    if (!result.allowed) {
      core.info(`Deferred ${workflow}: ${result.reason}${result.total === undefined ? "" : ` (${result.total}/${result.limit} recorded credits)`}${result.retryAfter ? `; recheck after ${result.retryAfter}` : ""}. No dispatch was admitted.`);
    }
    return result;
  };
}

module.exports = { WINDOW_MS, readWorkflowCreditLimits, readCreditCache, sumUsageRecords, budgetDecision, createCreditAdmission };
