"use strict";

const { AGENTIC_POLICY } = require("./agentic-policy.cjs");
const { isAutonomousGoal } = require("./agentic-autonomy.cjs");
const { PR_CI_WORKFLOW, REVIEW_WORKFLOWS, selectTrustedCheckRuns, verifyTrustedReviewEvidence } = require("./agentic-review-evidence.cjs");
const { createDispatchRecord, listControllerRuns } = require("./agentic-dispatch.cjs");
const { createCreditAdmission } = require("./agentic-credit-admission.cjs");
const {
  CODE_REVIEW_CHECK,
  FACTORY_MODE_LABELS,
  FACTORY_MODES,
  QA_CHECK,
  RISK_TIERS,
  SECURITY_CHECK,
  TRADING_SAFETY_CHECK,
  areAllowedPathPatternsWithin,
  areChangedFilesWithinAllowedPaths,
  compareRiskTiers,
  determineRiskTier,
  isNonShippingIssue,
  isKnownRiskTier,
  maxRiskTier,
  normalizeAllowedPathPatterns,
  resolveFactoryModeFromLabels,
} = require("./agentic-factory-policy.cjs");
const {
  AgenticIdentityError,
  isConfiguredAssignmentActor,
  isGitHubActionsBot,
  isResolvedCopilotActor,
  normalizeConfiguredUserNodeId,
  resolveRepositoryCopilotIdentity,
} = require("./agentic-identity.cjs");
const {
  ensureAutoMergeEnabled,
  resolveLatestIssueClaim,
  verifyPersistedAssignmentProvenance,
} = require("./agentic-lifecycle-reconciler.cjs");

const {
  autoMergeLabel: AUTO_MERGE_LABEL,
  blockedLabel: BLOCKED_LABEL,
  exhaustedLabel: EXHAUSTED_LABEL,
  failingConclusions: FAILING_CONCLUSIONS,
  lowRiskPathPattern: LOW_RISK_PATH_PATTERN,
  lowRiskStatuses: LOW_RISK_STATUSES,
  maxRepairCommits: MAX_REPAIR_COMMITS,
  mergeBlockingLabels: MERGE_BLOCKING_LABELS,
  nonRepairableReviewConclusions: NON_REPAIRABLE_REVIEW_CONCLUSIONS,
  passingCheckConclusions: PASSING_CHECK_CONCLUSIONS,
  securityExactPaths: SECURITY_EXACT_PATHS,
  securityPathPatterns: SECURITY_PATH_PATTERNS,
  selfHealBlockingLabels: SELF_HEAL_BLOCKING_LABELS,
  sensitiveTokenPattern: SENSITIVE_DOC_TOKEN_PATTERN,
  tradingSafetyExactPaths: TRADING_SAFETY_EXACT_PATHS,
  tradingSafetyPathPatterns: TRADING_SAFETY_PATH_PATTERNS,
  trustedAgentAuthors: TRUSTED_AGENT_AUTHORS,
  trustedReviewAssociations: TRUSTED_REVIEW_ASSOCIATIONS,
} = AGENTIC_POLICY;

const REVIEW_CHECK_NAME = CODE_REVIEW_CHECK;
const QA_CHECK_NAME = QA_CHECK;
const SECURITY_CHECK_NAME = SECURITY_CHECK;
const TRADING_SAFETY_CHECK_NAME = TRADING_SAFETY_CHECK;
const DEPRECATED_POLICY_CHECKS = Object.freeze([
  "Agentic merge policy",
  "Human boundary approval",
]);

const CLOSING_ISSUES_QUERY = `
  query FactoryClosingIssues($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      nameWithOwner
      pullRequest(number: $number) {
        id
        number
        headRefOid
        repository { nameWithOwner }
        closingIssuesReferences(first: 1, userLinkedOnly: false, excludeUserLinked: false) {
          totalCount
          nodes { number }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

function getLabels(pullRequest) {
  return new Set(
    (pullRequest.labels || [])
      .map((label) => label && label.name)
      .filter(Boolean),
  );
}

function isSameRepositoryPullRequest(pullRequest, repository) {
  return Boolean(
    pullRequest.head &&
      pullRequest.head.repo &&
      typeof pullRequest.head.repo.full_name === "string" &&
      pullRequest.head.repo.full_name.toLowerCase() ===
        repository.toLowerCase(),
  );
}

function isTrustedAgentPullRequest(
  pullRequest,
  repository,
  copilotIdentity,
) {
  const labels = getLabels(pullRequest);
  const title = pullRequest.title || "";
  const body = pullRequest.body || "";

  const actionsAuthor =
    isGitHubActionsBot(pullRequest.user) &&
    TRUSTED_AGENT_AUTHORS.has(pullRequest.user.login);
  const copilotAuthor = isResolvedCopilotActor(
    pullRequest.user,
    copilotIdentity,
  );
  return (
    isSameRepositoryPullRequest(pullRequest, repository) &&
    labels.has(AUTO_MERGE_LABEL) &&
    ((actionsAuthor &&
      title.startsWith("[docs-sync] ")) ||
      (copilotAuthor &&
        title.startsWith("[ai-dev] ") &&
        /<!-- factory-claim:[^>\s]+ -->/.test(body) &&
        /Refs #\d+(?!\d)/.test(body)))
  );
}

function getIssueFormSection(body, heading) {
  if (typeof body !== "string") {
    return undefined;
  }
  const sections = body.split(/^###\s+/m).slice(1);
  const matches = [];
  for (const section of sections) {
    const newline = section.indexOf("\n");
    const name = (newline === -1 ? section : section.slice(0, newline)).trim();
    if (name === heading) {
      const value = (newline === -1 ? "" : section.slice(newline + 1)).trim();
      matches.push(value && value !== "_No response_" ? value : undefined);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function getAgentImplementationReference(pullRequest, copilotIdentity) {
  const isImplementation =
    isResolvedCopilotActor(pullRequest.user, copilotIdentity) ||
    (pullRequest.title || "").startsWith("[ai-dev] ");
  if (!isImplementation) {
    return { required: false, valid: true };
  }

  const body = typeof pullRequest.body === "string" ? pullRequest.body : "";
  const claimMatches = [
    ...body.matchAll(/<!-- factory-claim:([^>\s]+) -->/g),
  ];
  const issueMatches = [...body.matchAll(/Refs #(\d+)(?!\d)/g)];
  const issueNumbers = [
    ...new Set(issueMatches.map((match) => Number(match[1]))),
  ];
  if (claimMatches.length !== 1 || issueNumbers.length !== 1) {
    return { required: true, valid: false };
  }
  return {
    required: true,
    valid: true,
    nonce: claimMatches[0][1],
    issueNumber: issueNumbers[0],
  };

}

async function verifyAgentImplementationProvenance({
  github,
  owner,
  repo,
  pullRequest,
  core,
  copilotIdentity,
  assignmentActorNodeId,
  allPullRequests,
  autonomous = false,
}) {
  const reference = getAgentImplementationReference(
    pullRequest,
    copilotIdentity,
  );
  if (!reference.required) {
    return { valid: true };
  }
  if (!reference.valid) {
    return { valid: false };
  }
  const correlated = (Array.isArray(allPullRequests)
    ? allPullRequests
    : []
  ).filter((candidate) => {
    const body =
      typeof candidate.body === "string" ? candidate.body : "";
    return body.includes(
      `<!-- factory-claim:${reference.nonce} -->`,
    );
  });
  if (
    correlated.length !== 1 ||
    correlated[0].number !== pullRequest.number
  ) {
    return {
      valid: false,
      pauseFactory: true,
      reason:
        correlated.length > 1
          ? "duplicate-pull-request-candidates"
          : "correlated-pull-request-mismatch",
    };
  }

  try {
    const [{ data: issue }, comments] = await Promise.all([
      github.rest.issues.get({
        owner,
        repo,
        issue_number: reference.issueNumber,
      }),
      github.paginate(github.rest.issues.listComments, {
        owner,
        repo,
        issue_number: reference.issueNumber,
        per_page: 100,
      }),
    ]);
    if (isNonShippingIssue(issue) || (autonomous && issue.state !== "open")) return { valid: false };
    const lifecycleLabels = getLabels(issue);
    if (
      ![
        "factory:claimed",
        "factory:implementing",
        "factory:pr-open",
        "factory:repairing",
      ].some((label) => lifecycleLabels.has(label))
    ) {
      return { valid: false };
    }
    const issueRiskLabels = [...lifecycleLabels].filter((label) =>
      Object.values(RISK_TIERS).includes(label),
    );
    if (issueRiskLabels.length !== 1) {
      return { valid: false };
    }
    const allowedPathResult = normalizeAllowedPathPatterns(
      getIssueFormSection(issue.body, "Allowed paths"),
    );
    if (!allowedPathResult.valid) {
      return { valid: false };
    }
    const declaredGoalNumber = Number(
      /#(\d+)/.exec(
        getIssueFormSection(issue.body, "Approved parent goal") || "",
      )?.[1],
    );
    if (!Number.isInteger(declaredGoalNumber) || declaredGoalNumber <= 0) {
      return { valid: false };
    }
    const parentResponse = await github.request(
      "GET /repos/{owner}/{repo}/issues/{issue_number}/parent",
      {
        owner,
        repo,
        issue_number: reference.issueNumber,
      },
    );
    if (
      !parentResponse.data ||
      parentResponse.data.number !== declaredGoalNumber
    ) {
      return { valid: false };
    }
    const [{ data: goal }, goalTimeline] = await Promise.all([
      github.rest.issues.get({
        owner,
        repo,
        issue_number: declaredGoalNumber,
      }),
      github.paginate(github.rest.issues.listEventsForTimeline, {
        owner,
        repo,
        issue_number: declaredGoalNumber,
        per_page: 100,
      }),
    ]);
    const goalLabels = getLabels(goal);
    if (
      goal.state !== "open" ||
      !goalLabels.has("factory:goal") ||
      !goalLabels.has("factory:goal-approved")
    ) {
      return { valid: false };
    }
    const latestGoalApproval = goalTimeline
      .filter(
        (event) =>
          event.event === "labeled" &&
          event.label &&
          event.label.name === "factory:goal-approved",
      )
      .sort(
        (left, right) =>
          Date.parse(right.created_at || "") -
          Date.parse(left.created_at || ""),
      )[0];
    if (autonomous ? !isAutonomousGoal(goal) : (
      !latestGoalApproval || !latestGoalApproval.actor ||
      latestGoalApproval.actor.type !== "User"
    )) {
      return { valid: false };
    }
    const goalMaxRiskTier = getIssueFormSection(
      goal.body,
      "Maximum autonomous risk tier",
    );
    const goalAllowedPathResult = normalizeAllowedPathPatterns(
      getIssueFormSection(goal.body, "Allowed paths"),
    );
    if (
      !isKnownRiskTier(goalMaxRiskTier) ||
      !goalAllowedPathResult.valid ||
      !areAllowedPathPatternsWithin(
        allowedPathResult.patterns,
        goalAllowedPathResult.patterns,
      )
    ) {
      return { valid: false };
    }

    const claim = resolveLatestIssueClaim(
      comments,
      reference.issueNumber,
    );
    if (
      claim.state !== "valid" ||
      claim.claim.issueNumber !== reference.issueNumber ||
      claim.claim.nonce !== reference.nonce
    ) {
      return { valid: false, reason: claim.reason };
    }
    const assignment = await verifyPersistedAssignmentProvenance({
      github,
      owner,
      repo,
      issue,
      comments,
      claim: claim.claim,
      now: new Date().toISOString(),
      copilotIdentity,
      assignmentActorNodeId,
    });
    return {
      valid: assignment.valid,
      pauseFactory: !assignment.valid,
      reason: assignment.reason,
      riskLabel: issueRiskLabels[0],
      allowedPaths: allowedPathResult.patterns,
      goalMaxRiskTier,
      issue,
      claimedAt: claim.claim.createdAt,
    };
  } catch (error) {
    core.warning(
      `Could not verify factory claim provenance for PR #${pullRequest.number}: ${getErrorMessage(error)}`,
    );
    return { valid: false };
  }
}

function isLowRiskPath(filename) {
  if (
    typeof filename !== "string" ||
    !LOW_RISK_PATH_PATTERN.test(filename)
  ) {
    return false;
  }

  return !SENSITIVE_DOC_TOKEN_PATTERN.test(filename);
}

function isLowRiskChange(files) {
  return (
    files.length > 0 &&
    files.every(
      (file) =>
        LOW_RISK_STATUSES.has(file.status) &&
        isLowRiskPath(file.filename) &&
        (!file.previous_filename || isLowRiskPath(file.previous_filename)),
    )
  );
}

function requiresSecurityReview(filename) {
  return Boolean(
    typeof filename === "string" &&
      (SECURITY_EXACT_PATHS.has(filename) ||
        SECURITY_PATH_PATTERNS.some((pattern) => pattern.test(filename))),
  );
}

function requiresTradingSafetyReview(filename) {
  return Boolean(
    typeof filename === "string" &&
      (TRADING_SAFETY_EXACT_PATHS.has(filename) ||
        TRADING_SAFETY_PATH_PATTERNS.some((pattern) => pattern.test(filename))),
  );
}

function getRequiredSpecialistChecks(files) {
  const filenames = files.flatMap((file) =>
    [file.filename, file.previous_filename].filter(Boolean),
  );
  return [
    ...(filenames.some(requiresSecurityReview) ? [SECURITY_CHECK_NAME] : []),
    ...(filenames.some(requiresTradingSafetyReview)
      ? [TRADING_SAFETY_CHECK_NAME]
      : []),
  ];
}

function getReviewState(pullRequest, reviews, sha) {
  const latestDecisiveReview = new Map();

  for (const review of reviews) {
    if (review.state === "COMMENTED") {
      continue;
    }
    const login = review.user && review.user.login;
    if (login) {
      latestDecisiveReview.set(login, review);
    }
  }

  const isCurrentTrustedHumanReview = (review) =>
    review.commit_id === sha &&
    review.user &&
    review.user.type === "User" &&
    review.user.login !== (pullRequest.user && pullRequest.user.login) &&
    TRUSTED_REVIEW_ASSOCIATIONS.has(review.author_association);

  const decisiveReviews = [...latestDecisiveReview.values()];
  return {
    hasCurrentHumanApproval: decisiveReviews.some(
      (review) =>
        review.state === "APPROVED" &&
        isCurrentTrustedHumanReview(review),
    ),
    hasCurrentHumanChangesRequested: decisiveReviews.some(
      (review) =>
        review.state === "CHANGES_REQUESTED" &&
        isCurrentTrustedHumanReview(review),
    ),
  };
}

function hasAnyBlockingLabel(pullRequest, blockingLabels) {
  const labels = getLabels(pullRequest);
  const title = pullRequest.title || "";

  return (
    [...blockingLabels].some((label) => labels.has(label)) ||
    (labels.has(AUTO_MERGE_LABEL) &&
      labels.has("docs-sync") &&
      !title.startsWith("[docs-sync] "))
  );
}

function hasBlockingLabel(pullRequest) {
  return hasAnyBlockingLabel(pullRequest, MERGE_BLOCKING_LABELS);
}

function hasSelfHealBlockingLabel(pullRequest) {
  return hasAnyBlockingLabel(pullRequest, SELF_HEAL_BLOCKING_LABELS);
}

function getCheckState(checkRuns, name) {
  const check = latestNamedCheck(checkRuns, name);
  if (!check) {
    return "missing";
  }
  if (check.status !== "completed") {
    return "pending";
  }
  if (check.factoryRunConclusion !== undefined && check.factoryRunConclusion !== "success") {
    return "failure";
  }
  return PASSING_CHECK_CONCLUSIONS.has(check.conclusion)
    ? "success"
    : "failure";
}

function getPolicyFiles(files) {
  return files.flatMap((file) => {
    const entries = [file];
    if (file.previous_filename) {
      entries.push({
        filename: file.previous_filename,
        status: file.status,
      });
    }
    return entries;
  });
}

function getDeclaredRiskLabel(pullRequest) {
  const labels = getLabels(pullRequest);
  if (labels.has("ready-for-human-review")) {
    return RISK_TIERS.BOUNDARY;
  }
  const riskLabels = [...labels].filter((label) =>
    Object.values(RISK_TIERS).includes(label),
  );
  if (riskLabels.length === 0) {
    return undefined;
  }
  return riskLabels.length === 1 ? riskLabels[0] : "risk:invalid";
}

function getRequestedChecks(pullRequest) {
  const labels = getLabels(pullRequest);
  return [
    ...(labels.has("needs-qa") ? [QA_CHECK_NAME] : []),
    ...(labels.has("security-review") ? [SECURITY_CHECK_NAME] : []),
    ...(labels.has("trading-safety") ? [TRADING_SAFETY_CHECK_NAME] : []),
  ];
}

function getAgentApprovalState(
  files,
  checkRuns,
  declaredRiskLabel,
  requestedChecks = [],
  autonomous = false,
) {
  const riskPolicy = determineRiskTier({
    files: getPolicyFiles(files),
    issueRiskLabel: declaredRiskLabel,
  });
  const observedSpecialistChecks = [
    QA_CHECK_NAME,
    SECURITY_CHECK_NAME,
    TRADING_SAFETY_CHECK_NAME,
  ].filter((name) => latestNamedCheck(checkRuns, name));
  const requiredSpecialistChecks = [
    ...(riskPolicy.tier === RISK_TIERS.ROUTINE ? [] : [QA_CHECK_NAME]),
    ...getRequiredSpecialistChecks(files),
    ...requestedChecks,
    ...observedSpecialistChecks,
  ];
  const deduplicatedSpecialistChecks = [...new Set(requiredSpecialistChecks)];
  const requiredChecks = [
    REVIEW_CHECK_NAME,
    ...deduplicatedSpecialistChecks,
  ];
  const checkStates = Object.fromEntries(
    requiredChecks.map((name) => [name, getCheckState(checkRuns, name)]),
  );
  const failedCheck = requiredChecks.find(
    (name) => checkStates[name] === "failure",
  );
  const waitingCheck = requiredChecks.find(
    (name) =>
      checkStates[name] === "missing" ||
      checkStates[name] === "pending",
  );

  return {
    approved: !failedCheck && !waitingCheck,
    checkStates,
    failedCheck,
    waitingCheck,
    requiredSpecialistChecks: deduplicatedSpecialistChecks,
    riskTier: riskPolicy.tier,
    riskReasons: riskPolicy.reasons,
    requiresHumanBoundaryApproval:
      riskPolicy.requiresHumanBoundaryApproval && !autonomous,
    riskDataValid: riskPolicy.issueRiskValid &&
      !riskPolicy.reasons.some((reason) => reason.startsWith("malformed") || reason.startsWith("migration-content-unavailable:")),
  };
}

function evaluateMergePolicy({
  pullRequest,
  files,
  reviews,
  checkRuns = [],
  repository,
  factoryMode = FACTORY_MODES.ACTIVE,
  agentImplementationProvenance = true,
  issueRiskLabel,
  issueAllowedPaths,
  goalMaxRiskTier,
  copilotIdentity,
  autonomous = false,
}) {
  const sha = pullRequest.head.sha;
  if (autonomous) {
    checkRuns = checkRuns.filter((check) =>
      check.head_sha === sha && check.app?.slug === "github-actions");
  }
  const sameRepository = isSameRepositoryPullRequest(
    pullRequest,
    repository,
  );
  const requiresVerifiedAgentProvenance =
    getAgentImplementationReference(pullRequest, copilotIdentity).required;
  const implementationScopeValid =
    requiresVerifiedAgentProvenance
      ? areChangedFilesWithinAllowedPaths(files, issueAllowedPaths)
      : !autonomous || areChangedFilesWithinAllowedPaths(getPolicyFiles(files), ["docs/**", "specs/**"]);
  const trustedAgent =
    isTrustedAgentPullRequest(
      pullRequest,
      repository,
      copilotIdentity,
    ) &&
    agentImplementationProvenance;
  const factoryEnrolled = getLabels(pullRequest).has(AUTO_MERGE_LABEL);
  const factoryModeBlocksAction =
    factoryEnrolled && factoryMode !== FACTORY_MODES.ACTIVE;
  const lowRisk = isLowRiskChange(files);
  const hardBlockingLabel = hasBlockingLabel(pullRequest);
  const selfHealBlockingLabel = hasSelfHealBlockingLabel(pullRequest);
  const requestedChecks = getRequestedChecks(pullRequest);
  const prRiskLabel = getDeclaredRiskLabel(pullRequest);
  const declaredRiskLabel =
    issueRiskLabel === undefined
      ? prRiskLabel
      : prRiskLabel === undefined
        ? issueRiskLabel
        : maxRiskTier(prRiskLabel, issueRiskLabel);
  const agentApproval = getAgentApprovalState(
    files,
    checkRuns,
    declaredRiskLabel,
    requestedChecks,
    autonomous,
  );
  const unresolvedRequestedCheck = requestedChecks.some(
    (name) => agentApproval.checkStates[name] !== "success",
  );
  const blockingLabel = hardBlockingLabel || unresolvedRequestedCheck;
  const riskExceedsGoal =
    requiresVerifiedAgentProvenance &&
    agentImplementationProvenance &&
    (!isKnownRiskTier(goalMaxRiskTier) ||
      compareRiskTiers(agentApproval.riskTier, goalMaxRiskTier) > 0);
  const {
    hasCurrentHumanApproval,
    hasCurrentHumanChangesRequested,
  } = getReviewState(pullRequest, reviews, sha);

  let state = "pending";
  let description = "A current human approval is required";

  if (pullRequest.draft) {
    description = "Draft pull requests cannot merge";
  } else if (hasCurrentHumanChangesRequested) {
    description = "A current human review requests changes";
  } else if (hardBlockingLabel) {
    description = "A blocking review label requires changes";
  } else if (autonomous && !trustedAgent) {
    description = "Autonomous merge requires a trusted factory-owned pull request";
  } else if (
    requiresVerifiedAgentProvenance &&
    !agentImplementationProvenance
  ) {
    description = "Factory claim provenance is invalid";
  } else if (!implementationScopeValid) {
    description = "PR changes escape issue allowed paths";
  } else if (riskExceedsGoal) {
    description = "PR risk exceeds approved goal";
  } else if (factoryModeBlocksAction) {
    description =
      factoryMode === FACTORY_MODES.SHADOW
        ? "Factory shadow mode does not authorize merge"
        : "Factory is paused";
  } else if (!sameRepository) {
    if (hasCurrentHumanApproval) {
      state = "success";
      description = "Current human approval satisfies fork policy";
    } else {
      description = "A current human approval is required for forked changes";
    }
  } else if (autonomous && !agentApproval.riskDataValid) {
    description = "Risk evidence is missing or malformed";
  } else if (agentApproval.failedCheck) {
    description = `${agentApproval.failedCheck} requires changes`;
  } else if (agentApproval.waitingCheck) {
    description = `Waiting for ${agentApproval.waitingCheck}`;
  } else if (agentApproval.requiresHumanBoundaryApproval) {
    description = "Explicit admin merge required for boundary PR";
  } else if (agentApproval.approved) {
    state = "success";
    description = "Current-head agent reviews approve this PR";
  }

  return {
    state,
    description,
    sameRepository,
    trustedAgent,
    agentImplementationProvenance,
    requiresVerifiedAgentProvenance,
    implementationScopeValid,
    riskExceedsGoal,
    factoryMode,
    factoryModeBlocksAction,
    lowRisk,
    hasBlockingLabel: blockingLabel,
    hasSelfHealBlockingLabel: selfHealBlockingLabel,
    hasCurrentHumanApproval,
    hasCurrentHumanChangesRequested,
    agentApproved: agentApproval.approved,
    agentCheckStates: agentApproval.checkStates,
    requiredSpecialistChecks: agentApproval.requiredSpecialistChecks,
    riskTier: agentApproval.riskTier,
    riskReasons: agentApproval.riskReasons,
    requiresHumanBoundaryApproval:
      agentApproval.requiresHumanBoundaryApproval,
  };
}

function closingIssuesEvidenceFailure(response, repository, pullRequest) {
  if (!response || typeof response !== "object" || Object.hasOwn(response, "errors")) {
    return "native-closing-issues-response-incomplete";
  }
  const nativeRepository = response.repository;
  const nativePull = nativeRepository?.pullRequest;
  const matchesRepository = (name) =>
    typeof name === "string" && name.toLowerCase() === repository.toLowerCase();
  if (!matchesRepository(nativeRepository?.nameWithOwner) ||
      !matchesRepository(nativePull?.repository?.nameWithOwner) ||
      typeof pullRequest.node_id !== "string" || !pullRequest.node_id ||
      nativePull?.id !== pullRequest.node_id ||
      nativePull?.number !== pullRequest.number ||
      nativePull?.headRefOid !== pullRequest.head.sha) {
    return "native-closing-issues-target-mismatch";
  }
  const connection = nativePull.closingIssuesReferences;
  if (!connection ||
      !Number.isSafeInteger(connection.totalCount) || connection.totalCount < 0 ||
      !Array.isArray(connection.nodes) ||
      connection.nodes.length !== Math.min(connection.totalCount, 1) ||
      !connection.nodes.every((issue) => Number.isSafeInteger(issue?.number) && issue.number > 0) ||
      connection.pageInfo?.hasNextPage !== (connection.totalCount > connection.nodes.length) ||
      (connection.nodes.length === 0
        ? connection.pageInfo?.endCursor !== null
        : typeof connection.pageInfo?.endCursor !== "string" || !connection.pageInfo.endCursor)) {
    return "native-closing-issues-connection-incomplete";
  }
  // Only a complete empty connection can authorize merge. One node suffices
  // to reject a nonempty connection; pagination cannot make it safe.
  return connection.totalCount === 0
    ? null
    : `native-closing-issues-present (${connection.totalCount})`;
}

async function assertNoClosingIssueReferences({ github, owner, repo, pullRequest, core }) {
  if (!Number.isSafeInteger(pullRequest?.number) || pullRequest.number <= 0 ||
      !/^[0-9a-f]{40}$/.test(pullRequest?.head?.sha)) {
    throw new Error("Invalid exact-head target for native issue-closure verification");
  }
  let response;
  let failure;
  try {
    response = await github.graphql(CLOSING_ISSUES_QUERY, {
      owner, repo, number: pullRequest.number,
    });
  } catch (error) {
    const status = getErrorStatus(error);
    failure = `native-closing-issues-read-failed${Number.isInteger(status) ? ` (HTTP ${status})` : ""}`;
  }
  failure ||= closingIssuesEvidenceFailure(response, `${owner}/${repo}`, pullRequest);
  if (!failure) return;

  const message = `Native issue-closure safeguard blocked PR #${pullRequest.number} at ${pullRequest.head.sha}: ${failure}.`;
  core.warning(message);
  const reports = await Promise.allSettled([
    github.rest.issues.addLabels({
      owner, repo, issue_number: pullRequest.number, labels: [BLOCKED_LABEL],
    }),
    github.rest.issues.createComment({
      owner, repo, issue_number: pullRequest.number,
      body: [
        "<!-- agentic-pr-reconciler:v1 issue-closure-block -->",
        "**Native issue-closure safeguard blocked merge**",
        `- Requested head: \`${pullRequest.head.sha}\``,
        `- Reason: ${failure}`,
        "- This guard did not authorize a merge. Issue completion remains owned by exact-source lifecycle evidence.",
        "- Correct the native association or evidence problem before removing the blocking label and retrying.",
      ].join("\n"),
    }),
  ]);
  const reportErrors = reports
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (reportErrors.length) {
    throw new AggregateError(reportErrors, `${message} Could not persist all blocking reports.`);
  }
  throw new Error(message);
}

async function verifyAutonomousMergeCandidate({
  github, evidenceClient, owner, repo, pullRequest, core, assignmentActorNodeId, serverUrl,
}) {
  if (!evidenceClient) throw new Error("Workflow evidence client is required for merge verification.");
  const copilotIdentity = await resolveRepositoryCopilotIdentity({
    github, owner, repo, verifyPinnedIdentity: true,
  });
  const [files, reviews, rawCheckRuns, allPullRequests] = await Promise.all([
    github.paginate(github.rest.pulls.listFiles, { owner, repo, pull_number: pullRequest.number, per_page: 100 }),
    github.paginate(github.rest.pulls.listReviews, { owner, repo, pull_number: pullRequest.number, per_page: 100 }),
    evidenceClient.paginate(evidenceClient.rest.checks.listForRef, { owner, repo, ref: pullRequest.head.sha, filter: "all", per_page: 100 }),
    github.paginate(github.rest.pulls.list, { owner, repo, state: "all", per_page: 100 }),
  ]);
  const checkRuns = await selectTrustedCheckRuns({
    github: evidenceClient, owner, repo, defaultBranch: "main", serverUrl,
    pullNumber: pullRequest.number, pullCreatedAt: pullRequest.created_at, headSha: pullRequest.head.sha, checkRuns: rawCheckRuns,
  });
  const provenance = await verifyAgentImplementationProvenance({
    github, owner, repo, pullRequest, core, copilotIdentity, allPullRequests,
    assignmentActorNodeId, autonomous: true,
  });
  const decision = evaluateMergePolicy({
    pullRequest, files, reviews, checkRuns, copilotIdentity, repository: `${owner}/${repo}`,
    factoryMode: FACTORY_MODES.ACTIVE, autonomous: true,
    agentImplementationProvenance: provenance.valid, issueRiskLabel: provenance.riskLabel,
    issueAllowedPaths: provenance.allowedPaths, goalMaxRiskTier: provenance.goalMaxRiskTier,
  });
  if (decision.state !== "success") return { valid: false, reason: decision.description };
  const evidence = await verifyTrustedReviewEvidence({
    github: evidenceClient, owner, repo, defaultBranch: "main", serverUrl,
    pullNumber: pullRequest.number, pullCreatedAt: pullRequest.created_at, headSha: pullRequest.head.sha, checkRuns,
    requiredChecks: [...AGENTIC_POLICY.requiredContexts, ...decision.requiredSpecialistChecks],
  });
  if (evidence.valid) {
    await assertNoClosingIssueReferences({ github, owner, repo, pullRequest, core });
  }
  return { ...evidence, issue: provenance.issue, claimedAt: provenance.claimedAt };
}

async function requestReviewForFinishedDraft({ github, core, owner, repo, pullRequest, assignmentActorNodeId }) {
  const timeline = await github.paginate(github.rest.issues.listEventsForTimeline, {
    owner, repo, issue_number: pullRequest.number, per_page: 100,
  });
  const lastWork = timeline.findLast((event) => event.event?.startsWith("copilot_work_"));
  const head = timeline.findLast((event) => event.event === "committed");
  if (lastWork?.event !== "copilot_work_finished" ||
      !isConfiguredAssignmentActor(lastWork.actor, assignmentActorNodeId) ||
      timeline.some((event) => event.event === "convert_to_draft" || event.event === "converted_to_draft") ||
      head?.sha !== pullRequest.head.sha || !(Date.parse(head.committer?.date) <= Date.parse(lastWork.created_at)) ||
      timeline.indexOf(head) > timeline.indexOf(lastWork)) {
    core.info(`PR #${pullRequest.number}: waiting for confirmed Copilot completion on the current draft head.`);
    return;
  }
  const { data: current } = await github.rest.pulls.get({ owner, repo, pull_number: pullRequest.number });
  if (current.node_id !== pullRequest.node_id || current.state !== "open" || !current.draft ||
      current.base?.ref !== "main" || !isSameRepositoryPullRequest(current, `${owner}/${repo}`) ||
      current.head.sha !== pullRequest.head.sha || current.body !== pullRequest.body || current.title !== pullRequest.title ||
      !getLabels(current).has(AUTO_MERGE_LABEL) || hasSelfHealBlockingLabel(current)) return;
  const { resolveHumanAttestedFactoryMode } = require("./agentic-automerge-sweeper.cjs");
  if (await resolveHumanAttestedFactoryMode({ github, core, owner, repo }) !== "active") return;
  const response = await github.graphql(
    "mutation ReadyOwnedDraft($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id headRefOid isDraft } } }",
    { id: current.node_id },
  );
  const ready = response?.markPullRequestReadyForReview?.pullRequest;
  if (ready?.id !== current.node_id || ready.headRefOid !== current.head.sha || ready.isDraft !== false) {
    throw new Error(`PR #${current.number}: draft handoff was not confirmed on the expected head.`);
  }
  core.info(`PR #${current.number}: ready for independent checks on the next reconciliation pass.`);
}

function hasPendingSpecialistReview({ requiredChecks, checkStates, ciFailed, autonomous }) {
  return requiredChecks.some((name) => {
    // QA consumes completed CI evidence. A demonstrated CI failure must be
    // repairable before QA runs; other specialist reviews still have to settle.
    if (autonomous && ciFailed && name === QA_CHECK_NAME) return false;
    return checkStates[name] === "missing" || checkStates[name] === "pending";
  });
}

function canAttemptSelfHeal({
  sameRepository,
  draft,
  trustedAgent,
  lowRisk,
  riskTier,
  hasBlockingLabel: blockingLabel,
  ciNeedsDispatch,
  reviewShouldDispatch,
  ciHeld,
  reviewHeld,
  specialistReviewPending = false,
}) {
  const effectiveRiskTier =
    riskTier || (lowRisk ? RISK_TIERS.ROUTINE : RISK_TIERS.BOUNDARY);
  return (
    sameRepository &&
    !draft &&
    trustedAgent &&
    getRepairAttemptLimit(effectiveRiskTier) > 0 &&
    !blockingLabel &&
    !ciNeedsDispatch &&
    !reviewShouldDispatch &&
    !ciHeld &&
    !reviewHeld &&
    !specialistReviewPending
  );
}

function getRepairAttemptLimit(riskTier) {
  if (riskTier === RISK_TIERS.ROUTINE) {
    return 2;
  }
  if (riskTier === RISK_TIERS.SENSITIVE) {
    return 1;
  }
  return 0;
}

function countRepairAttempts(commits, copilotIdentity) {
  return commits.filter(
    (commit) =>
      (isGitHubActionsBot(commit.author) ||
        isResolvedCopilotActor(commit.author, copilotIdentity)) &&
      commit.commit &&
      typeof commit.commit.message === "string" &&
      commit.commit.message.includes("[self-heal]"),
  ).length;
}

function dispatchCorrelationId(workflowId, number, sha) {
  return `agentic-pr:${number}:${sha}:${workflowId}`;
}

function dispatchMetadata(workflowId, number, sha) {
  return {
    head_sha: sha,
    correlation_id: dispatchCorrelationId(workflowId, number, sha),
  };
}

function pullRequestDispatchInputs(number) {
  return {
    pr: String(number),
    aw_context: JSON.stringify({
      item_type: "pull_request",
      item_number: number,
    }),
  };
}

function targetDispatchInputs(number) {
  return {
    target: String(number),
    aw_context: JSON.stringify({
      item_type: "pull_request",
      item_number: number,
    }),
  };
}

function latestNamedCheck(checkRuns, name) {
  return checkRuns
    .filter((check) => check.name === name)
    .sort((left, right) => right.id - left.id)[0];
}

function hasFailedCiRun(ciRuns) {
  const latestRun = ciRuns[0];
  return Boolean(
    latestRun &&
      latestRun.status === "completed" &&
      FAILING_CONCLUSIONS.has(latestRun.conclusion),
  );
}

function hasFailedReviewCheck(checkRuns) {
  const reviewCheck = latestNamedCheck(checkRuns, REVIEW_CHECK_NAME);
  return (
    reviewCheck &&
    reviewCheck.status === "completed" &&
    !NON_REPAIRABLE_REVIEW_CONCLUSIONS.has(reviewCheck.conclusion)
  );
}

function getErrorStatus(error) {
  return error && typeof error === "object" ? error.status : undefined;
}

function getErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function reconcileAgenticPullRequests({
  github,
  context,
  core,
  assignmentActorNodeId,
  autonomous = false,
  onVerifiedMerge,
  onDispatch,
  dispatchIdentity,
}) {
  autonomous = autonomous === true && AGENTIC_POLICY.autonomy.enabled;
  const { owner, repo } = context.repo;
  const repository = `${owner}/${repo}`;
  const admitCredits = createCreditAdmission({ github, owner, repo, core });
  const defaultBranch =
    (context.payload &&
      context.payload.repository &&
      context.payload.repository.default_branch) ||
    context.repo.default_branch;
  if (!defaultBranch) {
    throw new Error("Repository default branch is unavailable");
  }

  const allPullRequests = await github.paginate(github.rest.pulls.list, {
    owner,
    repo,
    state: "all",
    per_page: 100,
  });
  const pullRequests = allPullRequests.filter(
    (pullRequest) => pullRequest.state === "open",
  );
  let factoryMode = FACTORY_MODES.PAUSED;
  let factoryControlIssue;
  try {
    const controlIssues = await github.paginate(
      github.rest.issues.listForRepo,
      {
        owner,
        repo,
        state: "open",
        labels: "factory-control",
        per_page: 100,
      },
    );
    if (controlIssues.length === 1) {
      factoryControlIssue = controlIssues[0];
      factoryMode = resolveFactoryModeFromLabels(controlIssues[0].labels);
      if (factoryMode === FACTORY_MODES.ACTIVE) {
        const timeline = await github.paginate(
          github.rest.issues.listEventsForTimeline,
          {
            owner,
            repo,
            issue_number: controlIssues[0].number,
            per_page: 100,
          },
        );
        const activeEvents = timeline
          .filter(
            (event) =>
              event.event === "labeled" &&
              event.label &&
              event.label.name === "factory-mode:active",
          )
          .sort(
            (left, right) =>
              Date.parse(right.created_at || "") -
              Date.parse(left.created_at || ""),
          );
        if (
          activeEvents.length === 0 ||
          !activeEvents[0].actor ||
          activeEvents[0].actor.type !== "User"
        ) {
          factoryMode = FACTORY_MODES.PAUSED;
          core.warning(
            "Factory active mode lacks a current human label event; keeping enrolled PRs paused.",
          );
        }
      }
    } else {
      core.warning(
        `Expected exactly one open factory-control issue; found ${controlIssues.length}.`,
      );
    }
  } catch (error) {
    factoryMode = FACTORY_MODES.PAUSED;
    core.warning(
      `Could not resolve factory mode; keeping enrolled PRs paused: ${getErrorMessage(error)}`,
    );
  }

  const listRuns = async (workflowId, pullRequest) => {
    const { number: pullNumber, head: { sha: headSha } } = pullRequest;
    if (autonomous) {
      return listControllerRuns({
        github, owner, repo, defaultBranch, workflow: workflowId, pullNumber, headSha,
        pullCreatedAt: pullRequest.created_at,
      });
    }
    try {
      const response = await github.rest.actions.listWorkflowRuns({
        owner,
        repo,
        workflow_id: workflowId,
        per_page: 100,
      });
      const correlationId = dispatchCorrelationId(
        workflowId,
        pullNumber,
        headSha,
      );
      return response.data.workflow_runs
        .filter(
          (run) => run.head_sha === headSha ||
            (run.display_title === correlationId &&
              run.head_branch === defaultBranch &&
              run.event === "workflow_dispatch"),
        )
        .sort((left, right) => right.id - left.id);
    } catch (error) {
      if (getErrorStatus(error) === 404) {
        core.warning(`Workflow ${workflowId} is not available yet.`);
        return [];
      }
      throw error;
    }
  };

  const dispatch = async (workflowId, ref, inputs = {}) => {
    core.info(`Dispatching ${workflowId} on ${ref}.`);
    await github.rest.actions.createWorkflowDispatch({
      owner,
      repo,
      workflow_id: workflowId,
      ref,
      inputs,
    });
  };

  const listReviews = async (pullNumber) => {
    try {
      return await github.paginate(github.rest.pulls.listReviews, {
        owner,
        repo,
        pull_number: pullNumber,
        per_page: 100,
      });
    } catch (error) {
      if (
        getErrorStatus(error) === 403 ||
        getErrorStatus(error) === 404
      ) {
        if (autonomous) throw new Error(`Cannot verify current review vetoes for PR #${pullNumber}.`);
        core.warning(
          `Could not read reviews for PR #${pullNumber}; keeping the merge policy fail-closed.`,
        );
        return [];
      }
      throw error;
    }
  };

  const cancelDeprecatedPolicyChecks = async (
    sha,
    targetUrl,
    summary,
    existingCheckRuns,
  ) => {
    if (!sha) {
      return;
    }
    let checkRuns = existingCheckRuns;
    if (!checkRuns) {
      try {
        checkRuns = await github.paginate(github.rest.checks.listForRef, {
          owner,
          repo,
          ref: sha,
          filter: "all",
          per_page: 100,
        });
      } catch (error) {
        core.warning(
          `Could not enumerate deprecated policy checks for ${sha}: ${getErrorMessage(error)}`,
        );
        return;
      }
    }
    for (const check of checkRuns) {
      if (
        check.status === "completed" ||
        !DEPRECATED_POLICY_CHECKS.includes(check.name)
      ) {
        continue;
      }
      try {
        await github.rest.checks.update({
          owner,
          repo,
          check_run_id: check.id,
          name: check.name,
          status: "completed",
          conclusion: "cancelled",
          details_url: check.details_url || targetUrl,
          output: {
            title: check.name,
            summary,
          },
        });
      } catch (error) {
        core.warning(
          `Could not cancel deprecated ${check.name} check ${check.id} on ${sha}: ${getErrorMessage(error)}`,
        );
        continue;
      }
      Object.assign(check, {
        status: "completed",
        conclusion: "cancelled",
        output: {
          title: check.name,
          summary,
        },
      });
    }
  };

  const addLabels = async (pullRequest, labels) => {
    const present = getLabels(pullRequest);
    const missing = labels.filter((label) => !present.has(label));
    if (missing.length === 0) {
      return;
    }

    await github.rest.issues.addLabels({
      owner,
      repo,
      issue_number: pullRequest.number,
      labels: missing,
    });
  };

  let factoryPausedThisRun = false;
  const pauseFactoryControl = async (controlIssue, reason) => {
    if (factoryPausedThisRun || factoryMode !== FACTORY_MODES.ACTIVE) {
      return;
    }
    if (!controlIssue) {
      core.warning(`Cannot pause factory without one control issue: ${reason}`);
      return;
    }
    const labels = getLabels(controlIssue);
    for (const label of labels) {
      if (Object.hasOwn(FACTORY_MODE_LABELS, label)) {
        try {
          await github.rest.issues.removeLabel({
            owner,
            repo,
            issue_number: controlIssue.number,
            name: label,
          });
        } catch (error) {
          if (getErrorStatus(error) !== 404) {
            core.warning(
              `Could not remove ${label} while pausing factory: ${getErrorMessage(error)}`,
            );
          }
        }
      }
    }
    await github.rest.issues.addLabels({
      owner,
      repo,
      issue_number: controlIssue.number,
      labels: ["factory-mode:paused"],
    });
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: controlIssue.number,
      body: [
        "<!-- agentic-pr-reconciler:v1 factory-pause -->",
        "**Factory paused by PR reconciler**",
        `- Reason: ${reason}`,
        "- Automation cannot unpause; a human must restore `factory-mode:active`.",
      ].join("\n"),
    });
    factoryPausedThisRun = true;
    factoryMode = FACTORY_MODES.PAUSED;
  };

  const eventPullRequest = context.payload && context.payload.pull_request;
  if (
    context.eventName === "pull_request_target" &&
    context.payload?.action === "synchronize" &&
    context.payload?.before &&
    context.payload.before !== eventPullRequest?.head?.sha
  ) {
    await cancelDeprecatedPolicyChecks(
      context.payload.before,
      eventPullRequest?.html_url,
      "Superseded by a newer pull request head",
    );
  }
  if (
    context.eventName === "pull_request_target" &&
    context.payload?.action === "closed"
  ) {
    await cancelDeprecatedPolicyChecks(
      eventPullRequest?.head?.sha,
      eventPullRequest?.html_url,
      "Pull request is closed or merged",
    );
  }

  const backfillDeprecatedChecks =
    context.eventName === "workflow_dispatch" &&
    (context.payload?.inputs?.backfill_deprecated_checks === true ||
      context.payload?.inputs?.backfill_deprecated_checks === "true");
  if (backfillDeprecatedChecks) {
    for (const pullRequest of allPullRequests) {
      await cancelDeprecatedPolicyChecks(
        pullRequest.head?.sha,
        pullRequest.html_url,
        pullRequest.state === "open"
          ? "Synthetic policy checks are retired; policy is enforced before auto-merge"
          : "Pull request is closed or merged",
      );
    }
  }

  const hasCopilotCandidate = pullRequests.some(
    (pullRequest) =>
      (pullRequest.title || "").startsWith("[ai-dev] ") ||
      (pullRequest.user &&
        pullRequest.user.type === "Bot" &&
        pullRequest.user.login !== "github-actions[bot]"),
  );
  let copilotIdentity;
  let configuredAssignmentActorNodeId;
  if (hasCopilotCandidate && factoryMode === FACTORY_MODES.ACTIVE) {
    try {
      configuredAssignmentActorNodeId =
        normalizeConfiguredUserNodeId(assignmentActorNodeId);
      copilotIdentity = await resolveRepositoryCopilotIdentity({
        github,
        owner,
        repo,
        verifyPinnedIdentity: autonomous,
      });
    } catch (error) {
      const code =
        error instanceof AgenticIdentityError
          ? error.code
          : "copilot-identity-unexpected-error";
      await pauseFactoryControl(
        factoryControlIssue,
        `Canonical Copilot identity resolution failed (${code}).`,
      );
      throw new Error(
        "Canonical Copilot identity could not be established for PR reconciliation",
      );
    }
  }

  const reconciliationErrors = [];
  const recordReconciliationError = (pullRequest, error) => {
    const message = `Failed to reconcile PR #${pullRequest.number}: ${getErrorMessage(error)}`;
    core.warning(message);
    reconciliationErrors.push(new Error(message));
  };

  for (const pullRequest of pullRequests) {
    try {
      const number = pullRequest.number;
      const sha = pullRequest.head.sha;
      if (autonomous && pullRequest.auto_merge && getLabels(pullRequest).has(AUTO_MERGE_LABEL) &&
          isSameRepositoryPullRequest(pullRequest, repository)) {
        await github.graphql(
          "mutation DisableLegacyAutoMerge($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) { pullRequest { number } } }",
          { id: pullRequest.node_id },
        );
      }
      if (autonomous && (factoryMode !== FACTORY_MODES.ACTIVE || !getLabels(pullRequest).has(AUTO_MERGE_LABEL))) {
        continue;
      }
      const workflows = [...new Set(Object.values(REVIEW_WORKFLOWS))];
      const [files, reviews, commits, rawCheckRuns, runEntries] = await Promise.all([
          github.paginate(github.rest.pulls.listFiles, {
            owner,
            repo,
            pull_number: number,
            per_page: 100,
          }),
          listReviews(number),
          github.paginate(github.rest.pulls.listCommits, {
            owner,
            repo,
            pull_number: number,
            per_page: 100,
          }),
          github.paginate(github.rest.checks.listForRef, {
            owner,
            repo,
            ref: sha,
            filter: "all",
            per_page: 100,
          }),
          Promise.all(workflows.map(async (workflow) => [workflow, await listRuns(workflow, pullRequest)])),
        ]);
      const controllerRuns = new Map(runEntries);
      const checkRuns = autonomous ? await selectTrustedCheckRuns({
        github, owner, repo, defaultBranch,
        serverUrl: context.serverUrl || process.env.GITHUB_SERVER_URL || "https://github.com",
        pullNumber: number, pullCreatedAt: pullRequest.created_at, headSha: sha, checkRuns: rawCheckRuns,
        controllerRuns,
      }) : rawCheckRuns;
      const dispatchedRuns = (name) =>
        controllerRuns.get(REVIEW_WORKFLOWS[name]).filter((run) => run.event === "workflow_dispatch");
      const ciRuns = controllerRuns.get(PR_CI_WORKFLOW);
      const reviewRuns = dispatchedRuns(REVIEW_CHECK_NAME);
      const qaRuns = dispatchedRuns(QA_CHECK_NAME);
      const securityRuns = dispatchedRuns(SECURITY_CHECK_NAME);
      const tradingSafetyRuns = dispatchedRuns(TRADING_SAFETY_CHECK_NAME);
      await cancelDeprecatedPolicyChecks(
        sha,
        pullRequest.html_url,
        "Synthetic policy checks are retired; policy is enforced before auto-merge",
        checkRuns,
      );

      const implementationProvenance =
        await verifyAgentImplementationProvenance({
          github,
          owner,
          repo,
          pullRequest,
          core,
          copilotIdentity,
          assignmentActorNodeId: configuredAssignmentActorNodeId,
          allPullRequests,
          autonomous,
        });
      const policy = evaluateMergePolicy({
        pullRequest,
        files,
        reviews,
        checkRuns,
        repository,
        factoryMode,
        agentImplementationProvenance:
          implementationProvenance.valid,
        issueRiskLabel: implementationProvenance.riskLabel,
        issueAllowedPaths: implementationProvenance.allowedPaths,
        goalMaxRiskTier: implementationProvenance.goalMaxRiskTier,
        copilotIdentity,
        autonomous,
      });

      if (implementationProvenance.pauseFactory) {
        await pauseFactoryControl(
          factoryControlIssue,
          `PR #${number} has invalid assignment/PR provenance (${implementationProvenance.reason || "unknown"}).`,
        );
        continue;
      }
      if (
        policy.requiresVerifiedAgentProvenance &&
        !implementationProvenance.valid
      ) {
        continue;
      }

      if (autonomous && pullRequest.draft && policy.sameRepository && policy.trustedAgent &&
          policy.requiresVerifiedAgentProvenance && policy.implementationScopeValid && !policy.riskExceedsGoal &&
          !policy.factoryModeBlocksAction && !policy.hasSelfHealBlockingLabel && !policy.hasCurrentHumanChangesRequested) {
        await requestReviewForFinishedDraft({
          github, core, owner, repo, pullRequest, assignmentActorNodeId: configuredAssignmentActorNodeId,
        });
        continue;
      }

      const policyOperationsBlocked =
        !policy.sameRepository ||
        pullRequest.draft ||
        policy.factoryModeBlocksAction;
      if (policyOperationsBlocked) {
        continue;
      }

      if (autonomous && policy.trustedAgent) {
        const producers = [
          [ciRuns[0], AGENTIC_POLICY.requiredContexts.filter((name) => name !== REVIEW_CHECK_NAME)],
          [reviewRuns[0], [REVIEW_CHECK_NAME]],
          [qaRuns[0], [QA_CHECK_NAME]],
          [securityRuns[0], [SECURITY_CHECK_NAME]],
          [tradingSafetyRuns[0], [TRADING_SAFETY_CHECK_NAME]],
        ];
        const missing = producers.find(([run, names]) => run?.status === "completed" &&
          (run.conclusion === "action_required" || names.some((name) => !checkRuns.some((check) =>
            check.name === name && check.factoryRunId === run.id))));
        if (missing) {
          await pauseFactoryControl(factoryControlIssue,
            `PR #${number}: controller dispatch ${missing[0].id} ended without complete authenticated checks or requires platform approval.`);
          await addLabels(pullRequest, [BLOCKED_LABEL]);
          continue;
        }
        const failed = [...AGENTIC_POLICY.requiredContexts, ...policy.requiredSpecialistChecks]
          .some((name) => getCheckState(checkRuns, name) === "failure");
        if (failed && (getRepairAttemptLimit(policy.riskTier) === 0 || getLabels(pullRequest).has(EXHAUSTED_LABEL))) {
          await pauseFactoryControl(factoryControlIssue, `PR #${number} has a failed check but no permitted repair.`);
          await addLabels(pullRequest, [BLOCKED_LABEL]);
          continue;
        }
      }

      let policyWriteFailed = false;
      const runPolicyOperation = async (operation) => {
        try {
          await operation();
          return true;
        } catch (error) {
          policyWriteFailed = true;
          recordReconciliationError(pullRequest, error);
          return false;
        }
      };
      const humanBoundaryLabelNeeded =
        policy.requiresHumanBoundaryApproval &&
        !getLabels(pullRequest).has("ready-for-human-review");
      const addHumanBoundaryLabel = async () => {
        if (!humanBoundaryLabelNeeded) {
          return true;
        }
        return runPolicyOperation(() =>
          addLabels(pullRequest, ["ready-for-human-review"]),
        );
      };
      const dispatchForPullRequest = async (workflowId, inputs = {}) => {
        let dispatched = false;
        const completed = await runPolicyOperation(async () => {
          if (workflowId.endsWith(".lock.yml") && !(await admitCredits(workflowId)).allowed) return;
          const metadata = dispatchMetadata(workflowId, number, sha);
          if (autonomous) {
            if (typeof onDispatch !== "function") throw new Error("Autonomous dispatch requires a trusted receipt publisher.");
            const record = createDispatchRecord({ ...dispatchIdentity, pullNumber: number, headSha: sha, workflow: workflowId });
            metadata.correlation_id = record.correlation;
            await onDispatch(record);
          }
          await dispatch(workflowId, defaultBranch, {
            ...inputs,
            ...metadata,
          });
          dispatched = true;
        });
        return completed && dispatched;
      };
      if (policy.riskExceedsGoal) {
        await addHumanBoundaryLabel();
        await pauseFactoryControl(
          factoryControlIssue,
          `PR #${number} risk ${policy.riskTier} exceeds its approved goal ceiling.`,
        );
        continue;
      }

      const ciNeedsDispatch = ciRuns.length === 0;
      const reviewNeedsDispatch =
        reviewRuns.length === 0 &&
        (autonomous || policy.agentCheckStates[REVIEW_CHECK_NAME] === "missing");
      const ciHeld = ciRuns[0] && ciRuns[0].conclusion === "action_required";
      const ciShouldDispatch = ciNeedsDispatch || ciHeld;
      const reviewHeld =
        reviewRuns[0] && reviewRuns[0].conclusion === "action_required";
      const reviewShouldDispatch = reviewNeedsDispatch || reviewHeld;
      const securityRequired =
        policy.requiredSpecialistChecks.includes(SECURITY_CHECK_NAME);
      const qaRequired =
        policy.requiredSpecialistChecks.includes(QA_CHECK_NAME);
      const tradingSafetyRequired =
        policy.requiredSpecialistChecks.includes(
          TRADING_SAFETY_CHECK_NAME,
        );
      const securityShouldDispatch =
        securityRequired &&
        (autonomous || policy.agentCheckStates[SECURITY_CHECK_NAME] !== "success") &&
        (securityRuns.length === 0 ||
          securityRuns[0].conclusion === "action_required");
      const ciEvidenceComplete = AGENTIC_POLICY.requiredContexts
        .filter((name) => name !== REVIEW_CHECK_NAME)
        .every((name) => getCheckState(checkRuns.filter((check) =>
          !autonomous || check.head_sha === sha), name) === "success");
      const qaShouldDispatch =
        qaRequired &&
        (!autonomous || ciEvidenceComplete) &&
        (autonomous || policy.agentCheckStates[QA_CHECK_NAME] !== "success") &&
        (qaRuns.length === 0 ||
          qaRuns[0].conclusion === "action_required");
      const tradingSafetyShouldDispatch =
        tradingSafetyRequired &&
        (autonomous || policy.agentCheckStates[TRADING_SAFETY_CHECK_NAME] !== "success") &&
        (tradingSafetyRuns.length === 0 ||
          tradingSafetyRuns[0].conclusion === "action_required");
      const specialistReviewPending = hasPendingSpecialistReview({
        requiredChecks: policy.requiredSpecialistChecks,
        checkStates: policy.agentCheckStates,
        ciFailed: hasFailedCiRun(ciRuns),
        autonomous,
      });
      const hasPendingPolicyOperations =
        ciShouldDispatch ||
        reviewShouldDispatch ||
        securityShouldDispatch ||
        qaShouldDispatch ||
        tradingSafetyShouldDispatch ||
        humanBoundaryLabelNeeded;

      if (ciShouldDispatch) {
        await dispatchForPullRequest(PR_CI_WORKFLOW);
      }

      if (reviewShouldDispatch) {
        await dispatchForPullRequest(
          "code-review.lock.yml",
          pullRequestDispatchInputs(number),
        );
      }

      if (securityShouldDispatch) {
        await dispatchForPullRequest(
          "security-review.lock.yml",
          targetDispatchInputs(number),
        );
      }

      if (qaShouldDispatch) {
        await dispatchForPullRequest(
          "qa-test-plan.lock.yml",
          targetDispatchInputs(number),
        );
      }

      if (tradingSafetyShouldDispatch) {
        await dispatchForPullRequest(
          "trading-safety-review.lock.yml",
          targetDispatchInputs(number),
        );
      }

      await addHumanBoundaryLabel();

      if (
        policy.state === "success" &&
        !hasPendingPolicyOperations &&
        !policyWriteFailed &&
        (!autonomous || AGENTIC_POLICY.requiredContexts.every((name) =>
          getCheckState(checkRuns.filter((check) => check.head_sha === sha), name) === "success"))
      ) {
        if (autonomous) {
          const evidence = await verifyTrustedReviewEvidence({
            github, owner, repo, defaultBranch,
            serverUrl: context.serverUrl || process.env.GITHUB_SERVER_URL || "https://github.com",
            pullNumber: number, pullCreatedAt: pullRequest.created_at, headSha: sha, checkRuns,
            requiredChecks: [...AGENTIC_POLICY.requiredContexts, ...policy.requiredSpecialistChecks],
          });
          if (!evidence.valid) {
            core.warning(`PR #${number} is not merge-authorized: ${evidence.reason}.`);
            continue;
          }
        }
        await runPolicyOperation(async () => {
          if (!autonomous) return ensureAutoMergeEnabled({ github, core, pullRequest });
          if (typeof onVerifiedMerge !== "function") {
            throw new Error("Autonomous merging requires the isolated merge publisher.");
          }
          await assertNoClosingIssueReferences({ github, owner, repo, pullRequest, core });
          await onVerifiedMerge({ number, headSha: sha });
        });
      }

      if (
        !canAttemptSelfHeal({
          sameRepository: policy.sameRepository,
          draft: pullRequest.draft,
          trustedAgent: policy.trustedAgent,
          lowRisk: policy.lowRisk,
          riskTier: policy.riskTier,
          hasBlockingLabel: policy.hasSelfHealBlockingLabel,
          ciNeedsDispatch,
          reviewShouldDispatch,
          ciHeld,
          reviewHeld,
          specialistReviewPending,
        })
      ) {
        continue;
      }

      const ciFailure = hasFailedCiRun(ciRuns);
      const reviewFailure =
        hasFailedReviewCheck(checkRuns) ||
        policy.requiredSpecialistChecks.some(
          (name) => policy.agentCheckStates[name] === "failure",
        );
      if (!ciFailure && !reviewFailure) {
        continue;
      }

      const repairAttemptLimit = getRepairAttemptLimit(policy.riskTier);
      if (
        countRepairAttempts(commits, copilotIdentity) >=
        repairAttemptLimit
      ) {
        await addLabels(pullRequest, [EXHAUSTED_LABEL, BLOCKED_LABEL]);
        await pauseFactoryControl(
          factoryControlIssue,
          `PR #${number} exhausted its autonomous repair budget.`,
        );
        continue;
      }

      const healRuns = await listRuns("pr-self-heal.lock.yml", pullRequest);
      if (healRuns.length === 0) {
        await dispatchForPullRequest(
          "pr-self-heal.lock.yml",
          pullRequestDispatchInputs(number),
        );
        continue;
      }

      if (healRuns[0].status === "completed") {
        await addLabels(pullRequest, [EXHAUSTED_LABEL, BLOCKED_LABEL]);
        await pauseFactoryControl(
          factoryControlIssue,
          `PR #${number} completed a repair run without producing a recoverable head.`,
        );
      }
    } catch (error) {
      recordReconciliationError(pullRequest, error);
    }
  }

  if (reconciliationErrors.length > 0) {
    throw new AggregateError(
      reconciliationErrors,
      `Failed to reconcile ${reconciliationErrors.length} pull request operation(s)`,
    );
  }
}

module.exports = {
  AGENTIC_POLICY,
  AUTO_MERGE_LABEL,
  BLOCKED_LABEL,
  MERGE_BLOCKING_LABELS,
  SELF_HEAL_BLOCKING_LABELS,
  EXHAUSTED_LABEL,
  LOW_RISK_STATUSES,
  MAX_REPAIR_COMMITS,
  DEPRECATED_POLICY_CHECKS,
  QA_CHECK_NAME,
  REVIEW_CHECK_NAME,
  SECURITY_CHECK_NAME,
  TRUSTED_AGENT_AUTHORS,
  TRADING_SAFETY_CHECK_NAME,
  assertNoClosingIssueReferences,
  canAttemptSelfHeal,
  countRepairAttempts,
  evaluateMergePolicy,
  getAgentApprovalState,
  getCheckState,
  getDeclaredRiskLabel,
  getAgentImplementationReference,
  getIssueFormSection,
  getPolicyFiles,
  getRequestedChecks,
  getRepairAttemptLimit,
  getRequiredSpecialistChecks,
  getReviewState,
  hasBlockingLabel,
  hasSelfHealBlockingLabel,
  hasFailedCiRun,
  hasFailedReviewCheck,
  hasPendingSpecialistReview,
  isLowRiskChange,
  isLowRiskPath,
  isSameRepositoryPullRequest,
  isTrustedAgentPullRequest,
  verifyAgentImplementationProvenance,
  verifyAutonomousMergeCandidate,
  pullRequestDispatchInputs,
  requiresSecurityReview,
  requiresTradingSafetyReview,
  reconcileAgenticPullRequests,
  targetDispatchInputs,
};
