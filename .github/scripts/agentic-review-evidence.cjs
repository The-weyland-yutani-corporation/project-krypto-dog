"use strict";

const { AGENTIC_POLICY } = require("./agentic-policy.cjs");
const { loadRunReceipt } = require("./agentic-receipt.cjs");
const { listControllerRuns, verifyControllerDispatch } = require("./agentic-dispatch.cjs");
const PR_CI_WORKFLOW = "agentic-ci.yml";
const REVIEW_WORKFLOWS = Object.freeze({
  "Quality and evidence gates": PR_CI_WORKFLOW,
  "PostgreSQL migrations and execution": PR_CI_WORKFLOW,
  [AGENTIC_POLICY.reviewCheckName]: "code-review.lock.yml",
  "QA verification": "qa-test-plan.lock.yml",
  [AGENTIC_POLICY.securityCheckName]: "security-review.lock.yml",
  [AGENTIC_POLICY.tradingSafetyCheckName]: "trading-safety-review.lock.yml",
});

// GitHub can replace details_url with /runs/<check ID>. Find the producer
// from its dispatch, then join its immutable verdict to the native check.
async function latestVerdict(context, knownRuns) {
  const { github, owner, repo, workflow, pullNumber, headSha } = context;
  const [latest] = knownRuns ?? await listControllerRuns(context);
  if (!latest || latest.status !== "completed") return null;
  const { data: run } = await github.rest.actions.getWorkflowRun({ owner, repo, run_id: latest.id });
  if (run.id !== latest.id || run.run_attempt !== latest.run_attempt || run.display_title !== latest.display_title ||
      run.repository?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
      run.path !== `.github/workflows/${workflow}` || run.status !== "completed" ||
      !await verifyControllerDispatch({ ...context, run })) return null;
  const receipt = await loadRunReceipt({ github, owner, repo, run, headSha });
  if (workflow !== PR_CI_WORKFLOW && receipt.pullNumber !== pullNumber) return null;
  return { run, receipt };
}

async function selectTrustedCheckRuns({
  github, owner, repo, defaultBranch, serverUrl, pullNumber, pullCreatedAt, headSha, checkRuns,
  names = Object.keys(REVIEW_WORKFLOWS), controllerRuns,
}) {
  const producers = new Map();
  const selected = [];
  for (const name of names) {
    const workflow = REVIEW_WORKFLOWS[name];
    const candidates = checkRuns.filter((check) => check.name === name && check.head_sha === headSha &&
      check.app?.slug === "github-actions" && check.status === "completed");
    if (!workflow || !candidates.length) continue;
    if (!producers.has(workflow)) {
      producers.set(workflow, await latestVerdict({
        github, owner, repo, defaultBranch, workflow, pullNumber, pullCreatedAt, headSha,
      }, controllerRuns?.get(workflow)));
    }
    const producer = producers.get(workflow);
    if (!producer) continue;
    const { run, receipt } = producer;
    const verdicts = receipt.checks.filter((verdict) => verdict.name === name);
    if (verdicts.length !== 1) continue;
    const check = candidates.find((item) => item.id === verdicts[0].id && item.conclusion === verdicts[0].conclusion);
    if (!check || typeof check.details_url !== "string") continue;
    const root = `${serverUrl}/${owner}/${repo}`;
    const prefix = `${root}/actions/runs/${run.id}`;
    if (check.details_url !== `${root}/runs/${check.id}` &&
        !(check.details_url.startsWith(prefix) && /^(?:\/jobs?\/\d+)?\/?$/.test(check.details_url.slice(prefix.length)))) continue;
    selected.push({ ...check, factoryRunId: run.id, factoryRunConclusion: run.conclusion });
  }
  return selected;
}

async function verifyTrustedReviewEvidence(input) {
  const unknown = input.requiredChecks.find((name) => !REVIEW_WORKFLOWS[name]);
  if (unknown) return { valid: false, reason: `unknown-review:${unknown}` };
  const checks = await selectTrustedCheckRuns({ ...input, names: input.requiredChecks });
  for (const name of input.requiredChecks) {
    const check = checks.find((item) => item.name === name);
    if (check?.conclusion !== "success" || check.factoryRunConclusion !== "success") {
      return { valid: false, reason: `unverified-review:${name}` };
    }
  }
  return { valid: true };
}

module.exports = { PR_CI_WORKFLOW, REVIEW_WORKFLOWS, selectTrustedCheckRuns, verifyTrustedReviewEvidence };
