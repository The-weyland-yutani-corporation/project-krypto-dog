"use strict";

const { isGitHubActionsBot } = require("./agentic-identity.cjs");
const { loadSafeOutputOutcomes } = require("./agentic-receipt.cjs");
const { isNonShippingIssue, LIFECYCLE_STATE_VALUES, RISK_TIER_LABELS, areAllowedPathPatternsWithin, compareRiskTiers } = require("./agentic-factory-policy.cjs");
const { READINESS_FIELDS } = require("./agentic-queue-controller.cjs");
const { buildCandidate, IMPLEMENT_WORKFLOW_ID, resolveActiveGoal } = require("./agentic-queue-runtime.cjs");
const { AUTONOMOUS_GOAL_LABEL } = require("./agentic-autonomy.cjs");

async function assertAssignmentTarget({ github, owner, repo, env, core }) {
  const number = Number(env.CLAIM_ISSUE);
  if (env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
      env.GITHUB_ACTOR !== "github-actions[bot]" || env.GITHUB_TRIGGERING_ACTOR !== env.GITHUB_ACTOR ||
      env.GITHUB_RUN_ATTEMPT !== "1" || !Number.isSafeInteger(number) || number <= 0 ||
      String(number) !== env.CLAIM_ISSUE) {
    throw new Error("Assignment requires a fresh trusted queue dispatch on main.");
  }
  const [{ data: issue }, goals, comments] = await Promise.all([
    github.rest.issues.get({ owner, repo, issue_number: number }),
    github.paginate(github.rest.issues.listForRepo, { owner, repo, state: "open", labels: AUTONOMOUS_GOAL_LABEL, per_page: 100 }),
    github.paginate(github.rest.issues.listComments, { owner, repo, issue_number: number, per_page: 100 }),
  ]);
  const { resolveLatestIssueClaim } = require("./agentic-lifecycle-reconciler.cjs");
  const resolution = resolveLatestIssueClaim(comments, number, new Date().toISOString());
  const { goal, valid } = resolveActiveGoal(goals.filter((item) => !item.pull_request), { autonomous: true });
  if (!valid || issue.number !== number || issue.state !== "open" || isNonShippingIssue(issue) ||
      resolution.state !== "valid" || resolution.claim.nonce !== env.CLAIM_NONCE) {
    throw new Error("Assignment target, standing mission or trusted claim changed.");
  }
  const candidate = await buildCandidate({ github, owner, repo, issue, activeGoalNumber: goal.number, core });
  if (!candidate.labels.includes("agentic-factory") ||
      candidate.labels.filter((name) => LIFECYCLE_STATE_VALUES.includes(name)).join() !== "factory:claimed" ||
      !candidate.parentGoalApproved || candidate.milestone !== goal.milestone || !candidate.isLeaf ||
      !READINESS_FIELDS.every((key) => candidate[key] === true) ||
      compareRiskTiers(candidate.labels.find((label) => RISK_TIER_LABELS.includes(label)), goal.maxGoalRiskTier) > 0 ||
      !areAllowedPathPatternsWithin(candidate.allowedPaths, goal.goalAllowedPaths) ||
      !candidate.dependencyStates?.every((state) => state === "closed") ||
      !Array.isArray(issue.assignees) || issue.assignees.length || candidate.hasOpenPullRequest ||
      candidate.activeClaim?.nonce !== env.CLAIM_NONCE || Date.parse(resolution.claim.expiresAt) <= Date.now()) {
    throw new Error("Claimed ticket no longer satisfies assignment readiness.");
  }
}

// Safe outputs can prove a request failed, never that assignment took effect.
// Only the paired native timeline events can establish that.
async function inspectAssignmentRun({ github, owner, repo, claim }) {
  const { data } = await github.rest.actions.listWorkflowRuns({
    owner, repo, workflow_id: IMPLEMENT_WORKFLOW_ID, branch: "main", event: "workflow_dispatch",
    created: `>=${claim.createdAt}`, per_page: 100,
  });
  if (!Array.isArray(data.workflow_runs) || data.total_count !== data.workflow_runs.length || data.total_count > 100) {
    throw new Error("Incomplete assignment history.");
  }
  const matches = data.workflow_runs.filter((run) => run.display_title === `factory-assignment:${claim.nonce}`);
  if (!matches.length) return { state: "pending" };
  const [run] = matches;
  if (matches.length !== 1 || run.path !== `.github/workflows/${IMPLEMENT_WORKFLOW_ID}` ||
      run.repository?.full_name !== `${owner}/${repo}` || run.head_branch !== "main" ||
      !Number.isSafeInteger(run.id) || run.id <= 0 || run.event !== "workflow_dispatch" || run.run_attempt !== 1 ||
      !isGitHubActionsBot(run.actor) || !isGitHubActionsBot(run.triggering_actor) ||
      !(Date.parse(run.created_at) >= Date.parse(claim.createdAt) &&
        Date.parse(run.created_at) < Date.parse(claim.expiresAt))) {
    return { state: "invalid", reason: "assignment-dispatch-conflict" };
  }
  if (run.status !== "completed") return { state: "pending" };
  if (run.conclusion !== "success") return { state: "invalid", reason: `assignment-worker-failed:${run.id}` };
  const outcomes = await loadSafeOutputOutcomes({ github, owner, repo, run });
  const assigned = outcomes.filter((item) => item.type === "assign_to_agent");
  if (outcomes.length !== 1 || assigned.length !== 1 || assigned[0].status !== "success" || assigned[0].staged !== false) {
    const reason = outcomes.some((item) => item.type === "noop") ? "assignment-noop" : "assignment-output-unconfirmed";
    return { state: "invalid", reason: `${reason}:${run.id}` };
  }
  return { state: "requested", runId: run.id };
}

module.exports = { assertAssignmentTarget, inspectAssignmentRun };
