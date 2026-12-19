"use strict";

const { AGENTIC_POLICY } = require("./agentic-policy.cjs");

const GRAPHQL_FEATURES =
  "issues_copilot_assignment_api_support,coding_agent_model_selection";
const GITHUB_ACTIONS_BOT_LOGIN = "github-actions[bot]";
const MAX_SUGGESTED_ACTOR_PAGES = 100;

const SUGGESTED_ACTORS_QUERY = `
  query ResolveCopilotSuggestedActor(
    $owner: String!
    $repo: String!
    $after: String
  ) {
    repository(owner: $owner, name: $repo) {
      suggestedActors(
        capabilities: [CAN_BE_ASSIGNED]
        first: 100
        after: $after
      ) {
        nodes {
          __typename
          login
          ... on Bot {
            id
            databaseId
          }
          ... on User {
            id
            databaseId
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
`;

class AgenticIdentityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AgenticIdentityError";
    this.code = code;
  }
}

function actorType(actor) {
  if (!actor || typeof actor !== "object") {
    return undefined;
  }
  return actor.type || actor.__typename;
}

function actorNodeId(actor) {
  if (!actor || typeof actor !== "object") {
    return undefined;
  }
  if (typeof actor.node_id === "string" && actor.node_id.trim() !== "") {
    return actor.node_id;
  }
  if (typeof actor.id === "string" && actor.id.trim() !== "") {
    return actor.id;
  }
  return undefined;
}

function actorDatabaseId(actor) {
  if (!actor || typeof actor !== "object") {
    return undefined;
  }
  if (Number.isInteger(actor.databaseId) && actor.databaseId > 0) {
    return actor.databaseId;
  }
  if (Number.isInteger(actor.id) && actor.id > 0) {
    return actor.id;
  }
  return undefined;
}

function normalizeConfiguredUserNodeId(value) {
  if (
    typeof value !== "string" ||
    value.trim() === "" ||
    /\s/.test(value) ||
    value.length > 200
  ) {
    throw new AgenticIdentityError(
      "invalid-assignment-actor-node-id",
      "FACTORY_ASSIGNMENT_ACTOR_NODE_ID must be one non-empty stable User node ID",
    );
  }
  return value.trim();
}

function normalizeResolvedCopilotActor(actor, expectedLogin) {
  if (actorType(actor) !== "Bot" || actor.login !== expectedLogin) {
    throw new AgenticIdentityError(
      "invalid-copilot-suggested-actor",
      "The resolved Copilot suggested actor must be the expected Bot",
    );
  }
  const nodeId = actorNodeId(actor);
  const databaseId = actorDatabaseId(actor);
  if (!nodeId || !databaseId) {
    throw new AgenticIdentityError(
      "malformed-copilot-suggested-actor",
      "The resolved Copilot suggested actor lacks stable IDs",
    );
  }
  return Object.freeze({
    nodeId,
    databaseId,
    suggestedLogin: expectedLogin,
  });
}

async function resolveRepositoryCopilotIdentity({
  github,
  owner,
  repo,
  suggestedActorLogin = AGENTIC_POLICY.copilotSuggestedActorLogin,
  verifyPinnedIdentity = false,
}) {
  if (verifyPinnedIdentity) {
    // Assignment capability discovery and actor identity are different checks.
    // Resolve by stable numeric ID: both legacy and display usernames can
    // disappear independently of the bot's immutable server identity.
    const { data: actor } = await github.request("GET /user/{account_id}", {
      account_id: AGENTIC_POLICY.copilotBotDatabaseId,
    });
    if (actorType(actor) !== "Bot" ||
        actorNodeId(actor) !== AGENTIC_POLICY.copilotBotNodeId ||
        actorDatabaseId(actor) !== AGENTIC_POLICY.copilotBotDatabaseId) {
      throw new AgenticIdentityError("copilot-pinned-identity-mismatch", "GitHub did not return the configured canonical Copilot Bot identity");
    }
    return Object.freeze({
      nodeId: actorNodeId(actor), databaseId: actorDatabaseId(actor),
      suggestedLogin: AGENTIC_POLICY.copilotSuggestedActorLogin,
    });
  }
  if (!github || typeof github.graphql !== "function") {
    throw new AgenticIdentityError(
      "copilot-identity-api-unavailable",
      "GitHub GraphQL is unavailable for Copilot identity resolution",
    );
  }

  const matches = [];
  let after = null;
  let page = 0;
  do {
    page += 1;
    if (page > MAX_SUGGESTED_ACTOR_PAGES) {
      throw new AgenticIdentityError(
        "copilot-identity-pagination-overflow",
        "Copilot identity resolution exceeded the pagination bound",
      );
    }

    let response;
    try {
      response = await github.graphql(SUGGESTED_ACTORS_QUERY, {
        owner,
        repo,
        after,
        headers: {
          "GraphQL-Features": GRAPHQL_FEATURES,
        },
      });
    } catch (error) {
      throw new AgenticIdentityError(
        "copilot-identity-lookup-failed",
        `Could not resolve the repository Copilot actor: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const connection = response?.repository?.suggestedActors;
    if (
      !connection ||
      !Array.isArray(connection.nodes) ||
      !connection.pageInfo ||
      typeof connection.pageInfo.hasNextPage !== "boolean"
    ) {
      throw new AgenticIdentityError(
        "copilot-identity-response-malformed",
        "Copilot identity lookup returned an incomplete suggestedActors connection",
      );
    }

    for (const actor of connection.nodes) {
      if (actor && actor.login === suggestedActorLogin) {
        matches.push(actor);
      }
    }

    if (!connection.pageInfo.hasNextPage) {
      after = null;
      break;
    }
    if (
      typeof connection.pageInfo.endCursor !== "string" ||
      connection.pageInfo.endCursor === ""
    ) {
      throw new AgenticIdentityError(
        "copilot-identity-pagination-malformed",
        "Copilot identity lookup omitted a required pagination cursor",
      );
    }
    after = connection.pageInfo.endCursor;
  } while (after);

  const uniqueMatches = new Map();
  for (const actor of matches) {
    const normalized = normalizeResolvedCopilotActor(
      actor,
      suggestedActorLogin,
    );
    uniqueMatches.set(
      `${normalized.nodeId}:${normalized.databaseId}`,
      normalized,
    );
  }

  if (uniqueMatches.size !== 1) {
    throw new AgenticIdentityError(
      "copilot-identity-not-unique",
      `Expected exactly one ${suggestedActorLogin} Bot identity; found ${uniqueMatches.size}`,
    );
  }
  return uniqueMatches.values().next().value;
}

function isResolvedCopilotActor(actor, identity) {
  return Boolean(
    identity &&
      actorType(actor) === "Bot" &&
      actorNodeId(actor) === identity.nodeId &&
      actorDatabaseId(actor) === identity.databaseId,
  );
}

function isConfiguredAssignmentActor(actor, configuredNodeId) {
  return Boolean(
    actorType(actor) === "User" &&
      actorNodeId(actor) === configuredNodeId,
  );
}

function isGitHubActionsBot(actor) {
  return Boolean(
    actorType(actor) === "Bot" &&
      actor.login === GITHUB_ACTIONS_BOT_LOGIN,
  );
}

// A successful lookup of a public bot is not evidence that this credential
// can assign it in this repository. Never surface client errors or headers.
async function verifyAssignmentAccess({ github, owner, repo, assignmentActorNodeId }) {
  const expected = normalizeConfiguredUserNodeId(assignmentActorNodeId);
  let phase = "assignment-identity";
  try {
    const { data: user } = await github.rest.users.getAuthenticated();
    if (!isConfiguredAssignmentActor(user, expected)) throw new Error();
    phase = "repository-access";
    const { data: repository } = await github.rest.repos.get({ owner, repo });
    if (repository.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
        repository.default_branch !== "main" || repository.archived !== false ||
        repository.permissions?.push !== true || repository.allow_squash_merge !== true) throw new Error();
    phase = "copilot-assignability";
    const pinned = await resolveRepositoryCopilotIdentity({ github, owner, repo, verifyPinnedIdentity: true });
    const available = await resolveRepositoryCopilotIdentity({ github, owner, repo });
    if (available.nodeId !== pinned.nodeId || available.databaseId !== pinned.databaseId) throw new Error();
    phase = "publisher-readback";
    await github.rest.pulls.list({ owner, repo, state: "open", per_page: 1 });
    const { data: worker } = await github.rest.actions.getWorkflow({ owner, repo, workflow_id: "implement-ticket.lock.yml" });
    if (worker.path !== ".github/workflows/implement-ticket.lock.yml" || worker.state !== "active") throw new Error();
  } catch (error) {
    const status = Number.isInteger(error?.status) ? ` (HTTP ${error.status})` : "";
    throw new Error(`Factory preflight failed: ${phase}${status}. Check the dedicated identity and repository access.`);
  }
}

module.exports = {
  AgenticIdentityError,
  GITHUB_ACTIONS_BOT_LOGIN,
  GRAPHQL_FEATURES,
  SUGGESTED_ACTORS_QUERY,
  actorDatabaseId,
  actorNodeId,
  actorType,
  isConfiguredAssignmentActor,
  isGitHubActionsBot,
  isResolvedCopilotActor,
  normalizeConfiguredUserNodeId,
  resolveRepositoryCopilotIdentity,
  verifyAssignmentAccess,
};
