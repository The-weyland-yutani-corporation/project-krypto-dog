"use strict";

const { resolveHumanAttestedFactoryMode } = require("./agentic-automerge-sweeper.cjs");
const { assertNoClosingIssueReferences, getReviewState } = require("./agentic-pr-reconciler.cjs");
const delivery = require("./agentic-delivery.cjs");

async function readActiveMergeTarget({ github, owner, repo, pullRequest, core }) {
  if (await resolveHumanAttestedFactoryMode({ github, core, owner, repo }) !== "active") {
    core.info("Exact-head merge stopped: factory is no longer active.");
    return null;
  }
  const { data: current } = await github.rest.pulls.get({ owner, repo, pull_number: pullRequest.number });
  const labels = new Set((current.labels || []).map((label) => typeof label === "string" ? label : label.name));
  if (current.number !== pullRequest.number ||
      current.state !== "open" || current.draft || current.head.sha !== pullRequest.head.sha ||
      current.head.repo?.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
      current.base?.ref !== "main" || !labels.has("agentic-automerge") ||
      labels.has("blocked") || labels.has("self-heal-exhausted")) {
    core.info("Exact-head merge stopped: pull request changed after verification.");
    return null;
  }
  return current;
}

async function mergeVerifiedHead({ github, evidenceClient, owner, repo, pullRequest, core, assignmentActorNodeId, serverUrl }) {
  let current = await readActiveMergeTarget({ github, owner, repo, pullRequest, core });
  if (!current) return;
  const authorization = await require("./agentic-pr-reconciler.cjs").verifyAutonomousMergeCandidate({
    github, evidenceClient, owner, repo, pullRequest: current, core, assignmentActorNodeId, serverUrl,
  });
  if (!authorization.valid) {
    core.warning(`Exact-head merge stopped: ${authorization.reason}.`);
    return;
  }
  const slot = await delivery.deliveryAdmission({
    github: evidenceClient, owner, repo, core, issue: authorization.issue, claimedAt: authorization.claimedAt,
  });
  if (!slot.allowed) {
    core.info(`Exact-head merge waiting for verified delivery: ${slot.reason}.`);
    return;
  }
  // Receipt/provenance reads can take time. Re-read the emergency switch and
  // live enrollment after verification, immediately before the mutation.
  current = await readActiveMergeTarget({ github, owner, repo, pullRequest, core });
  if (!current) return;
  const reviews = await github.paginate(github.rest.pulls.listReviews, {
    owner, repo, pull_number: current.number, per_page: 100,
  });
  if (getReviewState(current, reviews, current.head.sha).hasCurrentHumanChangesRequested) {
    core.info("Exact-head merge stopped: a current review veto is present.");
    return;
  }
  if (current.mergeable_state === "behind") {
    await github.rest.pulls.updateBranch({
      owner, repo, pull_number: current.number, expected_head_sha: pullRequest.head.sha,
    });
    core.info("Updated the behind branch; fresh head verification is required before merge.");
    return;
  }
  if (current.mergeable_state !== "clean") {
    core.info(`Exact-head merge waiting for GitHub protection/mergeability: ${current.mergeable_state}.`);
    return;
  }
  if (current.base.sha !== slot.releaseSha) {
    core.info("The verified main revision changed; waiting for fresh delivery evidence.");
    return;
  }
  await assertNoClosingIssueReferences({ github, owner, repo, pullRequest: current, core });
  const { data } = await github.rest.pulls.merge({
    owner, repo, pull_number: current.number,
    sha: pullRequest.head.sha, merge_method: "squash",
    commit_title: `[factory] Merge PR #${current.number}`,
    commit_message: `Verified head: ${pullRequest.head.sha}\n\nIssue completion requires exact-source lifecycle evidence.`,
  });
  if (data.merged !== true) throw new Error(`GitHub declined the exact-head merge: ${data.message}`);
  core.info(`Merged PR #${current.number} at ${data.sha}.`);
}

module.exports = { mergeVerifiedHead };
