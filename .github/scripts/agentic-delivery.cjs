"use strict";

const { readFactoryControl } = require("./agentic-automerge-sweeper.cjs");
const { isConfiguredAssignmentActor, isGitHubActionsBot } = require("./agentic-identity.cjs");
const { AGENTIC_POLICY } = require("./agentic-policy.cjs");
const { selectTrustedCheckRuns } = require("./agentic-review-evidence.cjs");
const { isNonShippingIssue, LIFECYCLE_STATES } = require("./agentic-factory-policy.cjs");
const { verifySchedulerObservation } = require("./agentic-signals.cjs");
const production = require("./azure/production-evidence.cjs");

const CANARY = "agentic-factory-full-e2e.yml";
const HEARTBEAT = "docs/e2e/factory-full-heartbeat.md";
const DELIVERY_STATES = [LIFECYCLE_STATES.MERGED, LIFECYCLE_STATES.DEPLOYED_DEV];

// The first claim after a human activation is reserved for a fresh canary.
// A failed or interrupted run never releases the reservation.
async function readPilot({ github, owner, repo, core }) {
  const { mode, activation, controlNumber } = await readFactoryControl({ github, owner, repo, core });
  if (mode !== "active" || !Number.isFinite(Date.parse(activation?.created_at))) {
    return { state: "held", reason: "activation-not-attested" };
  }
  const { data } = await github.rest.actions.listWorkflowRuns({
    owner, repo, workflow_id: CANARY, branch: "main", per_page: 2,
  });
  const [run, previous] = data.workflow_runs;
  if (!run || Date.parse(run.created_at) < Date.parse(activation.created_at)) {
    return { state: "held", reason: "awaiting-full-canary", controlNumber, activationId: activation.id };
  }
  const trusted = (item) => item?.repository?.full_name === `${owner}/${repo}` &&
    item.path === `.github/workflows/${CANARY}` && item.head_branch === "main" &&
    ["schedule", "workflow_dispatch"].includes(item.event) && Number.isSafeInteger(item.id) &&
    item.id > 0 && item.run_attempt === 1 && Date.parse(item.created_at) >= Date.parse(activation.created_at);
  if (!trusted(run)) return { state: "held", reason: "invalid-canary-run" };
  const running = run.status === "in_progress";
  // A later scheduled canary must not deadlock the already claimed PR that
  // owns the only slot. This exception never admits another ordinary claim.
  if (running && !trusted(previous)) return { state: "pilot", runId: run.id };
  const proof = running ? previous : run;
  if (proof.status !== "completed" || proof.conclusion !== "success") {
    if (running) return { state: "pilot", runId: run.id };
    return { state: "held", reason: "canary-not-verified" };
  }
  const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, {
    owner, repo, run_id: proof.id, attempt_number: proof.run_attempt, per_page: 100,
  });
  if (jobs.length !== 1 || jobs[0].conclusion !== "success" ||
      !jobs[0].steps?.some((step) => step.name === "Verify replay-safe feedback" && step.conclusion === "success")) {
    return { state: "held", reason: "canary-feedback-not-verified" };
  }
  if (running) return { state: "pilot", runId: run.id, drainBefore: run.created_at };
  return { state: "open", runId: run.id };
}

function admitsIssue(pilot, issue, claimedAt) {
  if (pilot.state === "held" || (issue && isNonShippingIssue(issue))) return false;
  if (pilot.state === "open") return !issue?.title?.startsWith("[factory-canary]");
  if (pilot.drainBefore && issue && !issue.title?.startsWith("[factory-canary]") &&
      Date.parse(claimedAt) < Date.parse(pilot.drainBefore)) return true;
  if (pilot.state !== "pilot" || !issue || !isGitHubActionsBot(issue.user) ||
      issue.title !== `[factory-canary] Full autonomous cycle ${pilot.runId}`) return false;
  const { extractIssueFormSections, getIssueFormSection } = require("./agentic-queue-runtime.cjs");
  return getIssueFormSection(extractIssueFormSections(issue.body), "Allowed paths") === HEARTBEAT;
}

async function pendingDelivery({ github, owner, repo }) {
  for (const label of DELIVERY_STATES) {
    const waiting = await github.paginate(github.rest.issues.listForRepo, {
      owner, repo, state: "open", labels: label, per_page: 100,
    });
    if (waiting.some((item) => !item.pull_request)) return label;
  }
  return null;
}

// Native main evidence covers the gap before lifecycle labels catch up.
async function verifyReleaseBaseline({ github, owner, repo }) {
  const { data: repository } = await github.rest.repos.get({ owner, repo });
  const { data: ref } = await github.rest.git.getRef({ owner, repo, ref: "heads/main" });
  const releaseSha = ref.object?.sha;
  if (!/^[0-9a-f]{40}$/.test(releaseSha || "") || !Number.isSafeInteger(repository.id)) {
    throw new Error("Current main identity is unavailable.");
  }
  const delivery = await production.inspectProductionDelivery({
    github, owner, repo, repositoryId: repository.id, releaseSha,
  });
  if (delivery.state !== "success") {
    return { allowed: false, reason: delivery.reason, failed: delivery.state === "failure" };
  }
  if (!(await verifySchedulerObservation({ github, owner, repo, receipt: delivery.receipt }))) {
    return { allowed: false, reason: "awaiting-scheduler-observation" };
  }
  await production.assertCurrentMain({ github, owner, repo, releaseSha });
  return { allowed: true, releaseSha };
}

async function requestActivationPilot({ github, owner, repo, core, pilot }) {
  const { controlNumber, activationId } = pilot;
  if (pilot.reason !== "awaiting-full-canary" || !Number.isSafeInteger(activationId) || activationId < 1) {
    throw new Error("Missing a unique human activation event.");
  }
  const params = { owner, repo, issue_number: controlNumber };
  const marker = `<!-- factory-pilot-request:v1 ${activationId} -->`;
  const comments = await github.paginate(github.rest.issues.listComments, { ...params, per_page: 100 });
  if (comments.some((item) => isGitHubActionsBot(item.user) && item.body?.startsWith(marker))) {
    core.info("Pilot dispatch already reserved for this activation; not replaying it.");
    return;
  }
  const baseline = await verifyReleaseBaseline({ github, owner, repo });
  if (!baseline.allowed) {
    if (baseline.failed) throw new Error(`Pilot baseline failed: ${baseline.reason}.`);
    core.info(`Pilot awaiting verified current release: ${baseline.reason}.`);
    return;
  }
  const current = async () => {
    const next = await readPilot({ github, owner, repo, core });
    return next.activationId === activationId && next.controlNumber === controlNumber;
  };
  if (!(await current())) return;
  const { data } = await github.rest.issues.createComment({
    ...params, body: `${marker}\nReserved one full canary after human activation. This is dispatch intent, not completion.`,
  });
  if (!isGitHubActionsBot(data.user) || !data.body.startsWith(marker)) throw new Error("Unconfirmed pilot reservation.");
  await production.assertCurrentMain({ github, owner, repo, releaseSha: baseline.releaseSha });
  if (!(await current())) return;
  await github.rest.actions.createWorkflowDispatch({ owner, repo, workflow_id: CANARY, ref: "main" });
  core.info("Requested one full canary for the current activation.");
}

async function deliveryAdmission({ github, owner, repo, core, issue, claimedAt }) {
  const pilot = await readPilot({ github, owner, repo, core });
  if (!admitsIssue(pilot, issue, claimedAt)) return { allowed: false, reason: pilot.reason || "pilot-reserved" };
  const pending = await pendingDelivery({ github, owner, repo });
  if (pending) return { allowed: false, reason: pending };
  const baseline = await verifyReleaseBaseline({ github, owner, repo });
  if (!baseline.allowed) return baseline;
  const fresh = await readPilot({ github, owner, repo, core });
  if (fresh.runId !== pilot.runId || !admitsIssue(fresh, issue, claimedAt)) return { allowed: false, reason: "pilot-changed" };
  return baseline;
}

async function verifyCanaryHandoff({ github, owner, repo, pull, files, assignmentActorNodeId, serverUrl }) {
  const { getAgentApprovalState, getCheckState, getDeclaredRiskLabel, getRequestedChecks } = require("./agentic-pr-reconciler.cjs");
  const headSha = pull.head.sha;
  const [{ data: merged }, { data: commit }, checkRuns] = await Promise.all([
    github.rest.pulls.get({ owner, repo, pull_number: pull.number }),
    github.rest.repos.getCommit({ owner, repo, ref: pull.merge_commit_sha }),
    github.paginate(github.rest.checks.listForRef, { owner, repo, ref: headSha, filter: "all", per_page: 100 }),
  ]);
  if (merged.number !== pull.number || merged.merged !== true || merged.head.sha !== headSha ||
      !isConfiguredAssignmentActor(merged.merged_by, assignmentActorNodeId) ||
      merged.merge_commit_sha !== pull.merge_commit_sha || commit.sha !== pull.merge_commit_sha ||
      !commit.commit.message.startsWith(`[factory] Merge PR #${pull.number}\n\nVerified head: ${headSha}\n`)) {
    throw new Error("Canary merge is not bound to its publisher and checked head.");
  }
  const trusted = await selectTrustedCheckRuns({
    github, owner, repo, defaultBranch: "main", serverUrl, pullNumber: pull.number,
    pullCreatedAt: merged.created_at, headSha, checkRuns,
  });
  const approval = getAgentApprovalState(files, trusted, getDeclaredRiskLabel(merged), getRequestedChecks(merged), true);
  if (!approval.riskDataValid || !approval.approved ||
      AGENTIC_POLICY.requiredContexts.some((name) => getCheckState(trusted, name) !== "success")) {
    throw new Error("Canary lacks complete authenticated current-head checks.");
  }
  return trusted.map((check) => check.id);
}

module.exports = {
  readPilot, requestActivationPilot, admitsIssue, pendingDelivery, verifyReleaseBaseline, deliveryAdmission, verifyCanaryHandoff,
};
