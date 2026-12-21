"use strict";

const assert = require("node:assert/strict");
const { AUTONOMOUS_GOAL_LABEL, isAutonomousGoal } = require("./agentic-autonomy.cjs");
const { isGitHubActionsBot } = require("./agentic-identity.cjs");
const { isNonShippingIssue } = require("./agentic-factory-policy.cjs");
const { loadRunArchive, loadSafeOutputOutcomes } = require("./agentic-receipt.cjs");
const { resolveHumanAttestedFactoryMode } = require("./agentic-automerge-sweeper.cjs");
const production = require("./azure/production-evidence.cjs");

const REHEARSAL = /^<!-- factory-rehearsal:v1 ([a-f0-9]{40}):([1-9]\d*):([1-9]\d*) -->/;
const SIGNAL = /^<!-- factory-signal:v1 ([a-z0-9-]+) -->/;
const OBSERVER = "factory-scheduler-health.yml";
const labels = (issue) => (issue.labels || []).map((label) => typeof label === "string" ? label : label.name);

function rehearsalCorrelation(issue) {
  const marker = REHEARSAL.exec(issue.body || "");
  if (!marker || !isGitHubActionsBot(issue.user) || issue.pull_request || issue.state !== "open" ||
      labels(issue).sort().join() !== "agentic-factory,needs-triage,report" ||
      /gh-aw-threat-detected/i.test(issue.body)) return null;
  return `factory-rehearsal:${issue.number}:${marker[2]}:${marker[3]}`;
}

async function assertTriageTarget({ github, owner, repo, env }) {
  const number = Number(env.TARGET_ISSUE);
  assert(Number.isSafeInteger(number) && number > 0, "Triage requires one issue.");
  const { data: issue } = await github.rest.issues.get({ owner, repo, issue_number: number });
  assert(issue.number === number && issue.state === "open", "Triage requires an open issue.");
  if (env.REHEARSAL === "true") {
    assert(env.GITHUB_ACTOR === "github-actions[bot]" && env.GITHUB_TRIGGERING_ACTOR === env.GITHUB_ACTOR &&
      env.GITHUB_RUN_ATTEMPT === "1" && env.GITHUB_REF === "refs/heads/main" &&
      env.CORRELATION && rehearsalCorrelation(issue) === env.CORRELATION, "Invalid staged feedback dispatch.");
  } else {
    assert(!isNonShippingIssue(issue), "Control, report, rehearsal and quarantined issues cannot advance.");
  }
}

// Only trusted controllers call this writer. A signal is evidence for triage,
// never an instruction, an implementation ticket or authority to resume.
async function recordSignal({ github, owner, repo, signal }) {
  const { kind, runId, attempt, sha, rehearsal = false } = signal;
  assert(/^[a-z][a-z0-9-]{1,80}$/.test(kind) && /^[a-f0-9]{40}$/.test(sha) &&
    Number.isSafeInteger(runId) && runId > 0 && Number.isSafeInteger(attempt) && attempt > 0,
  "Invalid factory signal identity.");
  const goals = (await github.paginate(github.rest.issues.listForRepo, {
    owner, repo, state: "open", labels: AUTONOMOUS_GOAL_LABEL, per_page: 100,
  })).filter((item) => !item.pull_request);
  assert(goals.length === 1 && isAutonomousGoal(goals[0]), "Signal has no verified standing mission.");
  const [goal] = goals;
  const marker = rehearsal
    ? `<!-- factory-rehearsal:v1 ${sha}:${runId}:${attempt} -->`
    : `<!-- factory-signal:v1 ${kind} -->`;
  const event = `<!-- factory-observation:v1 ${runId}:${attempt} -->`;
  const source = `[${kind} run ${runId}, attempt ${attempt}](https://github.com/${owner}/${repo}/actions/runs/${runId}/attempts/${attempt})`;
  const evidence = `${event}\n${source} at \`${sha}\`.`;
  const previous = (await github.paginate(github.rest.issues.listForRepo, {
    owner, repo, labels: "agentic-factory", state: "all", per_page: 100,
  })).filter((issue) => !issue.pull_request && isGitHubActionsBot(issue.user) && issue.body?.startsWith(marker));
  const active = previous.filter((issue) => issue.state === "open");
  assert(active.length <= 1, "Multiple open records for one factory signal.");
  const seen = [];
  for (const item of previous) {
    if (item.body.includes(event)) {
      seen.push(item);
    } else if (!rehearsal && item.comments !== 0) {
      const comments = await github.paginate(github.rest.issues.listComments, {
        owner, repo, issue_number: item.number, per_page: 100,
      });
      if (comments.some((entry) => isGitHubActionsBot(entry.user) && entry.body?.startsWith(event))) seen.push(item);
    }
  }
  assert(seen.length <= 1, "Duplicate event records require reconciliation.");
  const existing = seen[0] || active[0];
  if (existing) {
    const { data: parent } = await github.request("GET /repos/{owner}/{repo}/issues/{issue_number}/parent",
      { owner, repo, issue_number: existing.number });
    assert(parent.number === goal.number, "Existing signal has lost its native mission parent.");
    if (seen.length || rehearsal) return { issue: existing, created: false };
    await github.rest.issues.createComment({ owner, repo, issue_number: existing.number, body: evidence });
    return { issue: existing, created: false };
  }
  const { data: issue } = await github.rest.issues.create({
    owner, repo,
    title: rehearsal ? `[factory-rehearsal] Scheduled paper observation ${runId}:${attempt}` : `[factory-incident] ${kind}`,
    body: [
      marker, evidence, `Standing mission: #${goal.number}.`,
      rehearsal
        ? "Non-shipping feedback rehearsal. Classify the verified scheduled paper observation; no incident or implementation."
        : "Triage this failure using trusted run evidence. Distinguish operator action from a testable software change. Do not retry, resume or deploy.",
    ].join("\n\n"),
    labels: ["agentic-factory", "needs-triage", ...(rehearsal ? ["report"] : ["priority:P0"])],
  });
  await github.request("POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", {
    owner, repo, issue_number: goal.number, sub_issue_id: issue.id,
  });
  return { issue, created: true };
}

async function recordWorkflowFailure({ github, context }) {
  const { owner, repo } = context.repo;
  const { data: run } = await github.rest.actions.getWorkflowRun({
    owner, repo, run_id: context.payload.workflow_run.id,
  });
  assert(run.id === context.payload.workflow_run.id && run.repository.id === context.payload.repository.id &&
    run.head_repository.id === run.repository.id &&
    run.head_branch === "main" && run.run_attempt === context.payload.workflow_run.run_attempt &&
    run.path === context.payload.workflow_run.path && run.status === "completed" &&
    ["failure", "timed_out", "startup_failure"].includes(run.conclusion), "Unconfirmed workflow failure.");
  const match = /^\.github\/workflows\/([a-z0-9-]+)(?:\.lock)?\.yml$/.exec(run.path);
  assert(match, "Invalid failed workflow source.");
  let kind = `${match[1]}-${run.conclusion.replaceAll("_", "-")}`;
  let sha = run.head_sha;
  if (run.path === `.github/workflows/${OBSERVER}`) {
    const name = `scheduler-health-${run.run_attempt}`;
    const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
      owner, repo, run_id: run.id, per_page: 100,
    });
    kind = "paper-scheduler-unknown";
    if (artifacts.some((item) => item.name === name && item.expired === false)) {
      const result = await loadRunArchive({ github, owner, repo, run, name });
      if (result.observerRunId === run.id && result.observerAttempt === run.run_attempt &&
          /^[a-f0-9]{40}$/.test(result.releaseSha) &&
          ["database-stopped", "hourly-failed", "hourly-missing", "daily-failed"].includes(result.state)) {
        // The trusted observer runs on main even when Azure still serves an
        // older release. Only verified delivery can bind this diagnostic.
        const observed = await production.inspectProductionDelivery({
          github, owner, repo, repositoryId: run.repository.id, releaseSha: result.releaseSha,
        });
        if (observed.state === "success" && result.productionRunId === observed.receipt.runId &&
            result.productionAttempt === observed.receipt.runAttempt && result.generation === observed.receipt.evidence.scheduleGeneration) {
          kind = `paper-${result.state}`;
          sha = result.releaseSha;
        }
      }
    }
  }
  return recordSignal({ github, owner, repo, signal: {
    kind, runId: run.id, attempt: run.run_attempt, sha,
  } });
}

async function verifySchedulerObservation({ github, owner, repo, receipt }) {
  const { data } = await github.rest.actions.listWorkflowRuns({
    owner, repo, workflow_id: OBSERVER, branch: "main", head_sha: receipt.releaseSha, per_page: 1,
  });
  const run = data.workflow_runs?.[0];
  if (!run || run.status !== "completed" || Date.parse(run.created_at) < Date.parse(receipt.generatedAt)) return false;
  assert(run.path === `.github/workflows/${OBSERVER}` && run.repository.full_name === `${owner}/${repo}` &&
    run.repository.id === receipt.repositoryId && run.head_repository.id === receipt.repositoryId && run.head_branch === "main" &&
    run.head_sha === receipt.releaseSha && run.conclusion === "success", "Latest scheduler health is not verified.");
  const result = await loadRunArchive({ github, owner, repo, run, name: `scheduler-health-${run.run_attempt}` });
  const observed = Date.parse(result.observedAt);
  assert(result.observerRunId === run.id && result.observerAttempt === run.run_attempt && result.state === "healthy" &&
    observed >= Date.parse(run.created_at) && observed <= Date.now() && Date.now() - observed <= production.SCHEDULER_HEALTH_WINDOW_MS &&
    result.releaseSha === receipt.releaseSha && result.productionRunId === receipt.runId &&
    result.productionAttempt === receipt.runAttempt && result.generation === receipt.evidence.scheduleGeneration,
  "Scheduler health is stale or belongs to another production attempt.");
  return true;
}

async function reserveRehearsal({ github, owner, repo, issue, correlation }) {
  const marker = `<!-- factory-triage-intent:v1 ${correlation} -->`;
  const params = { owner, repo, issue_number: issue.number };
  const comments = await github.paginate(github.rest.issues.listComments, { ...params, per_page: 100 });
  if (comments.some((entry) => isGitHubActionsBot(entry.user) && entry.body?.startsWith(marker))) return false;
  const { data } = await github.rest.issues.createComment({
    ...params, body: `${marker}\nReserved one staged PM triage. This is not proof of completion.`,
  });
  assert(isGitHubActionsBot(data.user) && data.body.startsWith(marker), "Unconfirmed feedback dispatch reservation.");
  return true;
}

async function readRehearsalRun({ github, owner, repo, issue }) {
  const correlation = rehearsalCorrelation(issue);
  assert(correlation, "Rehearsal lost its non-shipping identity.");
  const { data } = await github.rest.actions.listWorkflowRuns({
    owner, repo, workflow_id: "pm-triage.lock.yml", event: "workflow_dispatch", branch: "main",
    created: `>=${issue.created_at}`, per_page: 100,
  });
  assert(Array.isArray(data.workflow_runs) && data.workflow_runs.length === data.total_count &&
    data.total_count <= 100, "Incomplete PM triage history.");
  const runs = data.workflow_runs.filter((run) => run.display_title === correlation);
  if (!runs.length) return null;
  const [run] = runs;
  assert(runs.length === 1 && run.run_attempt === 1 && run.repository?.full_name === `${owner}/${repo}` &&
    run.head_sha === REHEARSAL.exec(issue.body)[1] && run.head_repository?.id === run.repository.id &&
    run.event === "workflow_dispatch" && run.head_branch === "main" && run.path === ".github/workflows/pm-triage.lock.yml" &&
    isGitHubActionsBot(run.actor) && isGitHubActionsBot(run.triggering_actor) &&
    Date.parse(run.created_at) >= Date.parse(issue.created_at), "Unexpected or duplicate rehearsal run.");
  if (run.status !== "completed") return null;
  assert.equal(run.conclusion, "success", "Staged PM triage failed.");
  const outcomes = await loadSafeOutputOutcomes({ github, owner, repo, run });
  assert(outcomes.length === 1 && outcomes[0].type === "add_comment" && outcomes[0].staged === true &&
    outcomes[0].status === "staged", "Expected exactly one staged PM triage result with no mutations.");
  return run.id;
}

async function verifyFeedbackCycle({ github, owner, repo, core, repositoryId, releaseSha }) {
  const context = { github, owner, repo, core };
  const checkActive = async () => {
    assert.equal(await resolveHumanAttestedFactoryMode(context), "active", "Factory stopped during feedback.");
    await production.assertCurrentMain({ ...context, releaseSha });
  };
  await checkActive();
  const delivery = await production.inspectProductionDelivery({ ...context, repositoryId, releaseSha });
  assert(delivery.state === "success" && delivery.receipt.authority.mode === "continuous",
    "Rehearsal requires verified continuous paper production, not an operator rollout.");
  const { runId, runAttempt, evidence } = delivery.receipt;
  const deadline = Date.now() + 20 * 60 * 1000;
  while (!(await verifySchedulerObservation({ ...context, receipt: delivery.receipt }))) {
    assert(Date.now() < deadline, "Timed out waiting for post-release scheduler health.");
    await new Promise((resolve) => setTimeout(resolve, 30000));
    await checkActive();
  }
  const signal = { kind: "paper-scheduled", sha: releaseSha, runId, attempt: runAttempt, rehearsal: true };
  const { issue, created } = await recordSignal({ ...context, signal });
  assert(created && rehearsalCorrelation(issue), "Rehearsal already exists or is missing its protected tags.");
  await github.rest.actions.createWorkflowDispatch({ owner, repo, workflow_id: "factory-queue-controller.yml", ref: "main" });
  while (Date.now() < deadline) {
    await checkActive();
    const triage = await readRehearsalRun({ ...context, issue });
    if (triage) {
      const replay = await recordSignal({ ...context, signal });
      assert(!replay.created && replay.issue.number === issue.number && replay.issue.body === issue.body &&
        rehearsalCorrelation(replay.issue) === rehearsalCorrelation(issue) &&
        replay.issue.assignees?.length === 0 && labels(replay.issue).sort().join() === labels(issue).sort().join(),
      "Feedback replay duplicated or advanced the rehearsal.");
      const params = { owner, repo, issue_number: issue.number, per_page: 100 };
      const children = await github.paginate("GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", params);
      assert(children.length === 0, "A rehearsal must not create implementation work.");
      const timeline = await github.paginate(github.rest.issues.listEventsForTimeline, params);
      assert(!timeline.some((entry) => entry.event === "assigned" || entry.event === "connected" ||
        entry.source?.issue?.pull_request || entry.label?.name === "ready-for-ai-dev" ||
        entry.label?.name === "factory:claimed"), "Rehearsal entered a shipping path.");
      const final = await production.inspectProductionDelivery({ ...context, repositoryId, releaseSha });
      assert(final.state === "success" && final.receipt.runId === runId && final.receipt.runAttempt === runAttempt &&
        final.receipt.evidence.authorizationId === evidence.authorizationId, "Production changed during feedback.");
      assert(await verifySchedulerObservation({ ...context, receipt: final.receipt }), "Scheduler observation changed during feedback.");
      assert.equal(await readRehearsalRun({ ...context, issue: replay.issue }), triage, "Triage result changed on replay.");
      await checkActive();
      const { data } = await github.rest.issues.update({
        owner, repo, issue_number: issue.number, labels: ["agentic-factory", "report"],
        state: "closed", state_reason: "not_planned",
      });
      assert(data.state === "closed" && data.state_reason === "not_planned", "Rehearsal closure not confirmed.");
      const summary = `Production ${runId}:${runAttempt} -> feedback #${issue.number} -> staged PM run ${triage}; replay deduplicated.`;
      core.info(summary);
      await core.summary.addHeading("Verified non-shipping feedback").addRaw(summary).write();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 30000));
  }
  throw new Error("Timed out awaiting the single staged PM triage result.");
}

module.exports = {
  SIGNAL, assertTriageTarget, rehearsalCorrelation, recordSignal, reserveRehearsal,
  recordWorkflowFailure, readRehearsalRun, verifySchedulerObservation, verifyFeedbackCycle,
};
