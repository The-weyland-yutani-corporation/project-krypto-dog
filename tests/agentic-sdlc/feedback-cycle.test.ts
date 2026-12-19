import { createHash } from "node:crypto";
import { productionPromotionFixture } from "../deployment/azure/production-promotion-fixture";
import { creditFixture } from "./credit-admission-fixture";
import { archive } from "./receipt-archive-fixture";

const signals = jest.requireActual<{
  verifyFeedbackCycle(input: object): Promise<void>;
  recordSignal(input: object): Promise<{ issue: { number: number }; created: boolean }>;
  recordWorkflowFailure(input: object): Promise<{ issue: { body: string }; created: boolean }>;
  assertTriageTarget(input: object): Promise<void>;
}>("../../.github/scripts/agentic-signals.cjs");
const { runFactoryIntake } = jest.requireActual<{
  runFactoryIntake(input: object): Promise<void>;
}>("../../.github/scripts/agentic-intake-controller.cjs");
const { renderAutonomousGoal } = jest.requireActual<{ renderAutonomousGoal(): string }>("../../.github/scripts/agentic-autonomy.cjs");
const { AGENTIC_POLICY } = jest.requireActual<{
  AGENTIC_POLICY: { autonomy: { goalTitle: string; milestone: string } };
}>("../../.github/scripts/agentic-policy.cjs");
const { productionAuthorization } = jest.requireActual<{
  productionAuthorization(input: object): string;
}>("../../.github/scripts/azure/production-evidence.cjs");

function feedbackFixture() {
  const f = productionPromotionFixture();
  const bot = { type: "Bot", login: "github-actions[bot]" };
  const goal = {
    number: 7, state: "open", title: AGENTIC_POLICY.autonomy.goalTitle, user: bot,
    body: renderAutonomousGoal(), milestone: { title: AGENTIC_POLICY.autonomy.milestone },
    labels: ["factory:goal", "factory:goal-approved", "factory:autonomous-goal"],
  };
  f.authority.mode = "continuous";
  f.authority.previous = { ...f.reference, runId: 800, releaseSha: "d".repeat(40) };
  f.run.event = "workflow_run";
  const id = productionAuthorization({
    env: f.env, binding: f.binding, authority: f.authority, scheduleGeneration: f.evidence.scheduleGeneration,
  });
  for (const proof of [f.reference, f.evidence, f.evidence.ready, f.evidence.scheduled]) proof.authorizationId = id;
  const observation = {
    observerRunId: 1002, observerAttempt: 1, state: "healthy", productionRunId: f.run.id, productionAttempt: f.run.run_attempt,
    releaseSha: f.sha, generation: f.evidence.scheduleGeneration, observedAt: f.time(68),
  };
  const worker = {
    ...f.run, id: 1003, run_attempt: 1, event: "workflow_dispatch", actor: bot, triggering_actor: bot,
    path: ".github/workflows/pm-triage.lock.yml", display_title: "", created_at: f.time(70),
  };
  const outcome = { type: "add_comment", status: "staged", staged: true };
  const bytes = () => archive(outcome, "safe-output-outcomes.jsonl");
  const state = { active: true, duplicate: false };
  const stored: Array<{ number: number; labels: string[]; body: string; state: string }> = [];
  const comments: Array<{ body: string; user: typeof bot }> = [];
  const create = jest.fn(async (values: { body: string; labels: string[] }) => {
    const issue = { ...values, id: 920, number: 42, state: "open", user: bot, created_at: f.time(69), assignees: [] };
    stored.push(issue);
    return { data: issue };
  });
  const update = jest.fn(async (values: { state: string; labels: string[] }) => ({ data: Object.assign(stored[0], values) }));
  const createComment = jest.fn(async ({ body }: { body: string }) => {
    const data = { body, user: bot };
    comments.push(data);
    return { data };
  });
  const issues = { listForRepo: "issues", listComments: "comments", listEventsForTimeline: "timeline",
    create, update, createComment, get: async () => ({ data: stored[0] }) };
  const context = { repo: { owner: "owner", repo: "project" }, payload: { repository: { default_branch: "main" } } };
  const core = {
    info: jest.fn(), warning: jest.fn(),
    summary: { addHeading: jest.fn().mockReturnThis(), addRaw: jest.fn().mockReturnThis(), write: jest.fn() },
  };
  const credits = creditFixture("pm-triage.lock.yml", "owner/project", f.time(70));
  const dispatch = jest.fn(async (params: { inputs: { issue: string; correlation_id: string; rehearsal: string } }) => {
    worker.display_title = params.inputs.correlation_id;
    await signals.assertTriageTarget({
      github: { rest: { issues } }, ...context.repo, env: {
        TARGET_ISSUE: params.inputs.issue, REHEARSAL: params.inputs.rehearsal, CORRELATION: worker.display_title,
        GITHUB_ACTOR: bot.login, GITHUB_TRIGGERING_ACTOR: bot.login, GITHUB_REF: "refs/heads/main", GITHUB_RUN_ATTEMPT: "1",
      },
    });
  });
  const intake = () => runFactoryIntake({
    core, context, now: f.time(70),
    queueResult: { mode: "active", activeGoal: { number: goal.number, concurrencyLimit: 1 }, budgetRemaining: 0, deliveryHold: "pilot-reserved" },
    github: {
      rest: { issues, actions: { ...credits.api, createWorkflowDispatch: dispatch } },
      paginate: async (method: unknown) => method === "comments" ? comments : method === credits.api.listWorkflowRuns ? [] : stored,
    },
  });
  const actions = f.github.rest.actions;
  const list = actions.listWorkflowRuns.getMockImplementation();
  const download = actions.downloadArtifact.getMockImplementation();
  if (!list || !download) throw new Error("Missing native fixture");
  actions.listWorkflowRuns.mockImplementation(async (args) => {
    if (args.workflow_id === "factory-scheduler-health.yml") return { data: { workflow_runs: [{
      ...f.run, id: 1002, run_attempt: 1, path: ".github/workflows/factory-scheduler-health.yml", created_at: f.time(66),
    }] } };
    if (args.workflow_id === "pm-triage.lock.yml") {
      const runs = state.duplicate ? [worker, worker] : [worker];
      return { data: { workflow_runs: runs, total_count: runs.length } };
    }
    return list(args);
  });
  actions.downloadArtifact.mockImplementation(async (args) => {
    if (args.artifact_id === 601) return { data: archive(observation) };
    if (args.artifact_id === 602) return { data: bytes() };
    return download(args);
  });
  actions.listWorkflowRunArtifacts.mockImplementation(async () => ({ data: { total_count: 1, artifacts: [{
    id: 602, name: "safe-outputs-items", expired: false, size_in_bytes: bytes().length,
    digest: `sha256:${createHash("sha256").update(bytes()).digest("hex")}`,
    workflow_run: { id: worker.id, repository_id: 456, head_repository_id: 456, head_sha: f.sha },
  }] } }));
  const github = {
    request: jest.fn(async () => ({ data: goal })),
    rest: {
      ...f.github.rest, issues,
      git: { getRef: async () => ({ data: { object: { sha: f.sha } } }) },
      actions: {
        ...actions,
        createWorkflowDispatch: jest.fn(async () => { await intake(); await intake(); }),
      },
    },
    paginate: async (method: unknown, args: Record<string, unknown>) => {
      if (method === "issues") {
        if (args.labels === "factory-control") return [{ number: 2, labels: [state.active ? "factory-mode:active" : "factory-mode:paused"] }];
        return args.labels === "factory:autonomous-goal" ? [goal] : stored;
      }
      if (method === "timeline") return [{ event: "labeled", label: { name: "factory-mode:active" }, actor: { type: "User" } }];
      if (method === "comments") return comments;
      if (typeof method === "string" && method.endsWith("/sub_issues")) return [];
      if (args.run_id === 1002) return [{ id: 601, expired: false, name: "scheduler-health-1" }];
      return f.github.paginate(method, args);
    },
  };
  const input = { github, ...context.repo, core, repositoryId: 456, releaseSha: f.sha };
  return { input, state, observation, create, update, dispatch, outcome, createComment, worker, stored, f,
    run: () => signals.verifyFeedbackCycle(input) };
}

describe("scheduled paper observation back to intake", () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date("2026-10-22T01:11:00Z") }));
  afterEach(() => jest.useRealTimers());

  it("replays the observation and two queue passes with only one non-shipping triage", async () => {
    const h = feedbackFixture();
    await h.run();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch).toHaveBeenCalledWith(expect.objectContaining({
      workflow_id: "pm-triage.lock.yml", inputs: expect.objectContaining({ rehearsal: "true", issue: "42" }),
    }));
    expect(h.stored[0]).toMatchObject({ state: "closed", state_reason: "not_planned", labels: ["agentic-factory", "report"] });
    expect(h.input.core.info).toHaveBeenCalledWith(expect.stringContaining("replay deduplicated"));
  });

  it.each(["pause", "wrong-generation", "unstaged", "duplicate", "rerun"] as const)("blocks release on %s", async (scenario) => {
    const h = feedbackFixture();
    if (scenario === "pause") h.state.active = false;
    if (scenario === "wrong-generation") h.observation.generation++;
    if (scenario === "unstaged") h.outcome.staged = false;
    if (scenario === "duplicate") h.state.duplicate = true;
    if (scenario === "rerun") h.worker.run_attempt++;
    const reason = {
      pause: "Factory stopped", "wrong-generation": "stale or belongs", unstaged: "exactly one staged PM",
      duplicate: "Unexpected or duplicate", rerun: "Unexpected or duplicate",
    }[scenario];
    await expect(h.run()).rejects.toThrow(reason);
    if (scenario === "pause" || scenario === "wrong-generation") expect(h.create).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it("groups distinct failures and does not comment again on replay", async () => {
    const h = feedbackFixture();
    const send = (runId: number) => signals.recordSignal({
      ...h.input, signal: { kind: "azure-deploy-prod-failure", runId, attempt: 1, sha: h.input.releaseSha },
    });
    await send(21);
    await send(21);
    await send(22);
    h.stored[0].state = "closed";
    await send(22);
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.createComment).toHaveBeenCalledTimes(1);
    expect(h.stored[0].labels).toEqual(["agentic-factory", "needs-triage", "priority:P0"]);
  });

  it.each([true, false])("binds scheduler incidents to an older deployed release only with matching evidence (%s)", async (matches) => {
    const h = feedbackFixture();
    const { github } = h.input;
    const observer = {
      ...h.f.run, id: h.observation.observerRunId, run_attempt: 1, head_sha: "d".repeat(40),
      path: ".github/workflows/factory-scheduler-health.yml", conclusion: "failure",
    };
    h.observation.state = "database-stopped";
    if (!matches) h.observation.generation++;
    github.rest.actions.getWorkflowRun.mockResolvedValueOnce({ data: observer });
    const context = { repo: { owner: "owner", repo: "project" }, payload: { workflow_run: observer, repository: observer.repository } };
    const { issue } = await signals.recordWorkflowFailure({ github, context });
    expect(issue.body).toContain(matches ? "paper-database-stopped" : "paper-scheduler-unknown");
    expect(issue.body).toContain(matches ? h.f.sha : observer.head_sha);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});
