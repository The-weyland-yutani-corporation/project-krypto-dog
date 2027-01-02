import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(__dirname, "../..");

function read(relativePath: string): string {
  return fs.readFileSync(path.join(root, relativePath), "utf8");
}

describe("agentic SDLC workflow contracts", () => {
  const reconciler = read(
    ".github/workflows/agentic-pr-reconciler.yml",
  );
  const reconcilerScript = read(
    ".github/scripts/agentic-pr-reconciler.cjs",
  );
  const ci = read(".github/workflows/ci.yml");
  const e2e = read(".github/workflows/agentic-sdlc-e2e.yml");
  const codeReview = read(".github/workflows/code-review.md");
  const docsSync = read(".github/workflows/docs-sync.md");
  const implementTicket = read(".github/workflows/implement-ticket.md");
  const qaReview = read(".github/workflows/qa-test-plan.md");
  const securityReview = read(".github/workflows/security-review.md");
  const selfHeal = read(".github/workflows/pr-self-heal.md");
  const tradingSafetyReview = read(
    ".github/workflows/trading-safety-review.md",
  );
  const devDeploy = read(".github/workflows/azure-deploy-dev.yml");
  const prodDeploy = read(".github/workflows/azure-deploy-prod.yml");
  const queueWorkflow = read(
    ".github/workflows/factory-queue-controller.yml",
  );
  const lifecycleWorkflow = read(
    ".github/workflows/agentic-lifecycle-reconciler.yml",
  );
  const autoMergeSweeper = read(
    ".github/workflows/agentic-automerge-sweeper.yml",
  );
  const autoMergeSweeperScript = read(
    ".github/scripts/agentic-automerge-sweeper.cjs",
  );
  const fullE2e = read(
    ".github/workflows/agentic-factory-full-e2e.yml",
  );
  const copilotSetup = read(
    ".github/workflows/copilot-setup-steps.yml",
  );

  it("loads the tested reconciler implementation only from the trusted base", () => {
    const triggers = reconciler.slice(reconciler.indexOf("on:"), reconciler.indexOf("concurrency:"));
    expect(triggers).not.toMatch(/^\s+pull_request_review:/m);
    expect(triggers).not.toMatch(/^\s+pull_request:/m);
    expect(triggers).not.toMatch(/^\s+pull_request_target:/m);
    expect(triggers).toContain("schedule:");
    expect(triggers).toContain("workflow_run:");
    expect(reconciler).toContain(
      "ref: ${{ github.event.repository.default_branch }}",
    );
    expect(reconciler).toContain("persist-credentials: false");
    expect(reconciler).toContain("sparse-checkout: |");
    expect(reconciler).toContain(".github/scripts");
    expect(reconciler).toContain(".github/agentic-policy.json");
    expect(reconciler).toContain(
      '".github/scripts/agentic-pr-reconciler.cjs"',
    );
    expect(reconciler).toContain(
      "await reconcileAgenticPullRequests({",
    );
    expect(reconciler).toContain("checks: write");
    expect(reconciler).toContain("pull-requests: write");
    expect(reconciler).toContain("backfill_deprecated_checks");
    expect(reconciler).toContain("default: false");
    expect(reconcilerScript).toContain("run.display_title === correlationId");
    expect(reconcilerScript).not.toContain("checks.create");
    expect(reconcilerScript).toContain("DEPRECATED_POLICY_CHECKS");
    expect(reconcilerScript).toContain(
      "dispatch(workflowId, defaultBranch",
    );
    expect(reconcilerScript).not.toContain("approveWorkflowRun");
    expect(reconciler).not.toContain("statuses: write");
  });

  it("confines the event-producing merge credential to the isolated publisher", () => {
    const verification = reconciler.slice(reconciler.indexOf("- name: Reconcile checks"), reconciler.indexOf("- name: Publish exact-head merges"));
    const publisher = reconciler.slice(reconciler.indexOf("- name: Publish exact-head merges"));
    expect(verification).not.toContain("secrets.GH_AW_AGENT_TOKEN");
    expect(publisher).toContain("MERGE_TOKEN_CONFIGURED");
    expect(publisher).toContain('process.env.MERGE_TOKEN_CONFIGURED !== "true"');
    expect(publisher).toContain("Array.isArray(approved)");
    expect(publisher).toContain("Number.isSafeInteger(item.number)");
    expect(publisher).toContain("github-token: ${{ secrets.GH_AW_AGENT_TOKEN }}");
  });

  it.each([
    ["queue controller", queueWorkflow, "agentic-queue-runtime.cjs"],
    [
      "lifecycle reconciler",
      lifecycleWorkflow,
      "agentic-lifecycle-reconciler.cjs",
    ],
  ])("loads the %s only from the trusted default branch", (_name, workflow, script) => {
    expect(workflow).toContain(
      "ref: ${{ github.event.repository.default_branch }}",
    );
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain(".github/scripts");
    expect(workflow).toContain(script);
    expect(workflow).not.toContain("ref: ${{ github.event.pull_request.head");
  });

  it("loads the auto-merge sweeper only from the trusted default branch", () => {
    expect(autoMergeSweeper).toContain(
      "ref: ${{ github.event.repository.default_branch }}",
    );
    expect(autoMergeSweeper).toContain("persist-credentials: false");
    expect(autoMergeSweeper).toContain("sparse-checkout: |");
    expect(autoMergeSweeper).toContain(".github/scripts");
    expect(autoMergeSweeper).toContain(".github/agentic-policy.json");
    expect(autoMergeSweeper).toContain(
      '".github/scripts/agentic-automerge-sweeper.cjs"',
    );
    expect(autoMergeSweeper).toContain(
      "await sweepAutoMergeReadyPullRequests({",
    );
    expect(autoMergeSweeper).not.toContain(
      "ref: ${{ github.event.pull_request.head",
    );
  });

  it("keeps the auto-merge sweeper unable to merge or forge evidence", () => {
    // The sweeper only queues a merge that branch protection still gates. It
    // must never hold a scope that lets it push, publish evidence, or bypass a
    // required context.
    expect(autoMergeSweeper).toContain("pull-requests: write");
    expect(autoMergeSweeper).toContain("contents: read");
    expect(autoMergeSweeper).not.toContain("contents: write");
    expect(autoMergeSweeper).not.toContain("checks: write");
    expect(autoMergeSweeper).not.toContain("statuses: write");
    // Never checks out an untrusted head.
    expect(autoMergeSweeper).not.toContain("pull_request_target:");
    expect(autoMergeSweeper).toContain("group: agentic-automerge-sweeper");
    expect(autoMergeSweeper).toContain("cancel-in-progress: false");

    for (const forbidden of [
      "pulls.merge",
      "pulls.updateBranch",
      "checks.create",
      "createCommitStatus",
      "addLabels",
    ]) {
      expect(autoMergeSweeperScript).not.toContain(forbidden);
    }
    expect(autoMergeSweeperScript).toContain("enablePullRequestAutoMerge");
    expect(autoMergeSweeperScript).toContain("mergeMethod: SQUASH");
  });

  it("serializes deterministic queue and lifecycle mutation", () => {
    expect(queueWorkflow).toContain("group: factory-queue-controller");
    expect(queueWorkflow).toContain("cancel-in-progress: false");
    expect(lifecycleWorkflow).toContain(
      "group: agentic-lifecycle-reconciler",
    );
    expect(lifecycleWorkflow).toContain("cancel-in-progress: false");
    expect(lifecycleWorkflow).not.toMatch(/^\s+status:/m);
  });

  it("runs automatic access and scheduler checks without admitting the queue writer", () => {
    const workflow = parse(queueWorkflow);
    const preflight = workflow.jobs.preflight;
    const writer = workflow.jobs["run-queue-controller"];
    const canWrite = new Function("github", "inputs", "cancelled", `return (${writer.if});`);
    const canCheck = new Function("github", `return (${preflight.if});`);
    const run = {
      path: ".github/workflows/factory-scheduler-health.yml", head_repository: { id: 3 },
      head_sha: "abc", conclusion: "success",
    };
    const event = { ref: "refs/heads/main", sha: "abc", event: { repository: { id: 3 }, workflow_run: run } };
    expect(workflow.on.workflow_run.workflows).toEqual(["Factory Scheduler Health"]);
    expect(Object.values(preflight.permissions)).not.toContain("write");
    for (const event_name of ["push", "workflow_run"]) {
      expect(canCheck({ ...event, event_name })).toBe(true);
      expect(canWrite({ ...event, event_name }, {}, () => false)).toBe(false);
    }
    for (const change of [{ head_sha: "stale" }, { conclusion: "failure" }, { head_repository: { id: 4 } }]) {
      expect(canCheck({ ...event, event_name: "workflow_run",
        event: { ...event.event, workflow_run: { ...run, ...change } } })).toBe(false);
    }
    const dispatch = { ...event, event_name: "workflow_dispatch" };
    expect(canWrite(dispatch, { preflight_only: true }, () => false)).toBe(false);
    expect(canWrite(dispatch, { preflight_only: false }, () => false)).toBe(true);
    expect(canWrite({ ...event, event_name: "schedule" }, {}, () => false)).toBe(true);
  });

  it("binds lifecycle assignment provenance to the human-governed stable actor ID", () => {
    expect(lifecycleWorkflow).toContain(".github/agentic-policy.json");
    expect(lifecycleWorkflow).toContain(
      "FACTORY_ASSIGNMENT_ACTOR_NODE_ID: ${{ vars.FACTORY_ASSIGNMENT_ACTOR_NODE_ID }}",
    );
    expect(lifecycleWorkflow).toContain(
      "assignmentActorNodeId:",
    );
    expect(reconciler).toContain(
      "FACTORY_ASSIGNMENT_ACTOR_NODE_ID: ${{ vars.FACTORY_ASSIGNMENT_ACTOR_NODE_ID }}",
    );
  });

  it("keeps the traditional E2E workflow manual-only", () => {
    const triggerBlock = e2e.slice(
      e2e.indexOf("on:"),
      e2e.indexOf("concurrency:"),
    );

    expect(triggerBlock).toContain("workflow_dispatch:");
    expect(triggerBlock).not.toMatch(
      /^\s+(pull_request|pull_request_target|push|schedule|workflow_run):/m,
    );
    expect(triggerBlock).toContain("- happy-path");
    expect(triggerBlock).toContain("- self-heal");
    expect(e2e).toContain("Require human-activated factory mode");
    expect(e2e).toContain('labels: "factory-control"');
    expect(e2e).toContain('actor?.type !== "User"');
  });

  it("assigns claimed issues to the coding agent instead of editing directly", () => {
    const triggerBlock = implementTicket.slice(
      implementTicket.indexOf("on:"),
      implementTicket.indexOf("permissions:"),
    );

    expect(triggerBlock).toContain("workflow_dispatch:");
    expect(triggerBlock).toContain("claim_nonce:");
    expect(triggerBlock).not.toContain("issues:");
    expect(implementTicket).toContain("assign-to-agent:");
    expect(implementTicket).toContain("custom-agent: project-krypto-dev");
    expect(implementTicket).toContain('agent: "copilot"');
    expect(implementTicket).toContain("declared `Risk tier`");
    expect(implementTicket).toContain("Require attested factory activation before assignment");
    expect(implementTicket).toContain("resolveHumanAttestedFactoryMode");
    expect(implementTicket).toContain(
      "target: ${{ github.event.inputs.issue }}",
    );
    expect(implementTicket).not.toContain("create-pull-request:");
  });

  it("prepares the coding-agent workspace with pinned project dependencies", () => {
    expect(copilotSetup).toContain("node-version-file: .nvmrc");
    expect(copilotSetup).toContain("run: npm ci");
    expect(copilotSetup).toContain("github/gh-aw-actions/setup-cli@v1.2.2");
  });

  it("emits machine-readable reviews and retains head-refresh requirements", () => {
    for (const workflow of [codeReview, securityReview, tradingSafetyReview, qaReview]) {
      expect(workflow).toContain("inputs.head_sha || github.event.pull_request.number");
      expect(workflow).toContain('git checkout --detach "${EXPECTED_HEAD_SHA}"');
      expect(workflow.indexOf("git checkout --detach")).toBeLessThan(workflow.indexOf("- name: Restore trusted agent instructions"));
    }
    for (const workflow of [securityReview, tradingSafetyReview, qaReview]) {
      expect(workflow).toContain("github.event.issue.number || inputs.target || github.ref");
    }
    expect(ci).toContain("group: ci-${{ github.workflow }}-${{ inputs.head_sha || github.event.pull_request.number || github.ref }}");
    expect(qaReview).toContain("Materialize the exact dispatched QA head");
    expect(qaReview).toContain('git checkout --detach "${EXPECTED_HEAD_SHA}"');
    expect(qaReview).toContain('node "${RUNNER_TEMP}/restore-qa-instructions.cjs"');
    expect(qaReview).toContain("CHECK_NAME: QA verification");
    expect(qaReview).toContain("create-pr-check:");
    expect(qaReview).not.toContain("remove-labels:");
    expect(securityReview).not.toContain("remove-labels:");
    expect(tradingSafetyReview).not.toContain("remove-labels:");
    expect(qaReview).toContain("reruns");
    expect(securityReview).toContain("reruns");
    expect(tradingSafetyReview).toContain("reruns");
    expect(reconciler).toContain("QA Test Plan");
  });

  it.each([
    ["security-review", "security-review"],
    ["qa-test-plan", "needs-qa"],
    ["trading-safety-review", "trading-safety"],
  ])("keeps skipped labels from cancelling the requested %s review before activation", (id, label) => {
    const compiled = parse(read(`.github/workflows/${id}.lock.yml`));
    expect(compiled.concurrency.group).toContain(`github.event.label.name != '${label}' && github.run_id || 'review'`);
    expect(compiled.jobs.activation.if).toContain(`github.event.label.name == '${label}'`);
    expect(compiled.jobs.conclusion.concurrency.group).toContain("github.run_id");
  });

  it.each([
    ["qa-test-plan", "needs-qa"],
    ["security-review", "security-review"],
  ])("refreshes %s only for an eligible, already requested maintenance PR", (id, label) => {
    const compiled = parse(read(`.github/workflows/${id}.lock.yml`));
    expect(compiled.on.pull_request.types).toContain("synchronize");
    const condition = compiled.jobs.pre_activation.if.replaceAll("labels.*.name", "labels");
    const eligible = new Function("github", "contains", `return (${condition});`);
    const run = (labels: string[], draft = false, repo = 1) => eligible({
      event_name: "pull_request", repository_id: 1,
      event: { action: "synchronize", repository: { default_branch: "main" },
        pull_request: { head: { repo: { id: repo } }, base: { ref: "main" }, draft, labels } },
    }, (items: string[], name: string) => items.includes(name));
    expect(run([label])).toBe(true);
    expect(run([])).toBe(false);
    expect(run([label], true)).toBe(false);
    expect(run([label], false, 2)).toBe(false);
    for (const hold of ["blocked", "self-heal-exhausted", "agentic-automerge"]) {
      expect(run([label, hold])).toBe(false);
    }
  });

  it("waits for successful native CI on the maintenance head and rejects stale or partial evidence", async () => {
    const compiled = parse(read(".github/workflows/qa-test-plan.lock.yml"));
    const step = compiled.jobs.agent.steps.find((s: { name: string }) => s.name === "Wait for current maintenance PR CI");
    const eligible = new Function("github", "contains",
      `return (${step.if.slice(3, -2).replaceAll("labels.*.name", "labels")});`);
    const trigger = (event_name: string, action: string, labels = ["needs-qa"]) => eligible({
      event_name, event: { action, pull_request: { labels } },
    }, (items: string[], name: string) => items.includes(name));
    expect(trigger("pull_request", "labeled")).toBe(true);
    expect(trigger("pull_request", "synchronize")).toBe(true);
    expect(trigger("pull_request", "labeled", ["needs-qa", "agentic-automerge"])).toBe(false);
    expect(trigger("issues", "labeled")).toBe(false);
    const execute = new Function("github", "context", "core", "setTimeout", "require", `return (async () => { ${step.with.script} })();`);
    const pr = { number: 8, head: { sha: "abc" }, base: { sha: "def" }, state: "open", draft: false, labels: [{ name: "needs-qa" }] };
    const run = { id: 42, event: "pull_request", path: ".github/workflows/ci.yml", run_attempt: 2,
      head_sha: "abc", head_repository: { id: 3 }, pull_requests: [pr], status: "completed", conclusion: "success" };
    const policy = read(".github/agentic-policy.json");
    const { merge } = JSON.parse(policy);
    const jobs = merge.requiredContexts.filter((name: string) => name !== merge.reviewCheck).map((name: string, i: number) =>
      ({ id: i + 1, name, run_id: 42, run_attempt: 2, head_sha: "abc", status: "completed", conclusion: "success" }));
    const required = jobs.map(({ id, name, conclusion }: { id: number; name: string; conclusion: string }) => ({ id, name, conclusion }));
    jobs.push({ ...jobs[0], id: 99, name: "Optional suite", status: "queued", conclusion: null });
    const actions = {
      listWorkflowRuns: jest.fn().mockResolvedValueOnce({ data: { total_count: 0, workflow_runs: [] } })
        .mockResolvedValue({ data: { total_count: 1, workflow_runs: [run] } }),
      listJobsForWorkflowRunAttempt: jest.fn().mockResolvedValue({ data: { total_count: jobs.length, jobs } }),
    };
    const pulls = { get: jest.fn().mockResolvedValue({ data: pr }) };
    const repos = { getContent: jest.fn().mockResolvedValue({ data: { content: Buffer.from(policy).toString("base64") } }) };
    const writeFileSync = jest.fn();
    const check = () => execute({ rest: { actions, pulls, repos } },
      { payload: { pull_request: pr, repository: { id: 3 } }, repo: { owner: "o", repo: "r" } },
      { info: jest.fn() }, (done: () => void) => done(), () => ({ writeFileSync }));
    await expect(check()).resolves.toBeUndefined();
    const [file, evidence] = writeFileSync.mock.calls[0];
    expect(qaReview).toContain(`cat ${file}`);
    expect(JSON.parse(evidence)).toEqual({ pr: 8, base: "def", head: "abc", run: 42, attempt: 2, jobs: required });
    expect(actions.listWorkflowRuns).toHaveBeenCalledTimes(2);
    pulls.get.mockResolvedValueOnce({ data: { ...pr, head: { sha: "new" } } });
    await expect(check()).rejects.toThrow("PR changed");
    pulls.get.mockResolvedValueOnce({ data: { ...pr, base: { sha: "new" } } });
    await expect(check()).rejects.toThrow("PR changed");
    for (const change of [{ status: "queued", conclusion: null }, { conclusion: "failure" }]) {
      actions.listJobsForWorkflowRunAttempt.mockResolvedValueOnce({
        data: { total_count: jobs.length, jobs: [{ ...jobs[0], ...change }, ...jobs.slice(1)] },
      });
      await expect(check()).rejects.toThrow("exact-head CI jobs");
    }
    jobs[0].run_attempt = 1;
    await expect(check()).rejects.toThrow("exact-head CI jobs");
    run.conclusion = "failure";
    await expect(check()).rejects.toThrow("did not pass");
    run.head_sha = "old";
    await expect(check()).rejects.toThrow("Timed out");
    expect(writeFileSync).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["code", codeReview],
    ["security", securityReview],
    ["trading safety", tradingSafetyReview],
    ["QA", qaReview],
  ])("grounds %s review in committed PR evidence, not checkout changes", (_name, workflow) => {
    const prompt = workflow.split(/\r?\n---\r?\n/)[1];
    expect(prompt).toContain("GitHub REST");
    expect(prompt).toContain("matching the head to the trigger or dispatched SHA");
    expect(prompt).toContain("`git diff <merge_base_sha> <head_sha> --`");
    expect(prompt).toContain("`git show <head_sha>:<path>`");
    expect(prompt).toContain("fully paginated");
    expect(prompt).toContain("omitted/truncated patches");
    expect(prompt).toContain("workspace diagnostics, not PR evidence");
    expect(prompt).toContain("`git ls-tree <merge_base_sha> -- <path>`");
    expect(prompt).toContain("`git ls-tree <head_sha> -- <path>`");
    expect(prompt).toContain("report an incomplete review and a failing check");
    expect(prompt).toContain("Missing local history is not an empty diff");
  });

  it("bounds general-review duplication under the configured credit limits", () => {
    expect(codeReview).toContain("Do not launch overlapping security");
    expect(codeReview).toContain("specialist escalation labels and independently required checks");
    expect(codeReview).toContain("non-overlapping scopes");
    expect(codeReview).toContain("committed-diff coverage and the final verdict");
    expect(codeReview).toContain("one compact changed-file inventory and exact-head CI summary");
    expect(codeReview).toContain("Reuse completed exact-head CI and retained test evidence");
    expect(codeReview).toContain("passing CI never substitutes for reviewing the changed behavior");
    expect(codeReview).toContain("Do not sacrifice coverage or verdict quality to fit a budget");
    expect(codeReview).toContain("review still fails; do not request alternate runs or a higher limit");
    expect(codeReview).toMatch(/^max-ai-credits: 5000\r?$/m);
    expect(codeReview).toMatch(/^max-daily-ai-credits: 20000\r?$/m);
  });

  it("enrolls docs-sync repairs without arming unverified auto-merge", () => {
    expect(docsSync).toContain('      - "specs/**"');
    expect(docsSync).toContain("auto-merge: false");
    expect(docsSync).toContain("protected-files: fallback-to-issue");
    expect(docsSync).toContain("labels: [agentic-factory, docs-sync, agentic-automerge]");
  });

  it("runs trading-safety review for every canonical or attempted proposal spec", () => {
    expect(tradingSafetyReview).toContain('- "specs/**"');
  });

  it("correlates trusted workflow dispatches to an exact pull-request head", () => {
    expect(ci).toContain("correlation_id:");
    expect(ci).toContain("head_sha:");
    expect(ci).toContain("Verify dispatched head");
    expect(ci).toContain("if: inputs.head_sha != ''");
    for (const workflow of [
      codeReview,
      qaReview,
      securityReview,
      tradingSafetyReview,
    ]) {
      expect(workflow).toContain("correlation_id:");
      expect(workflow).toContain("head_sha:");
      expect(workflow).toContain("pre-agent-steps:");
      expect(workflow).toContain("Restore trusted agent instructions");
      expect(workflow).toContain("Verify dispatched PR head");
      expect(workflow).toContain("create-pr-check:");
      expect(workflow).toContain("checks: write");
      expect(workflow).toContain("pull-requests: read");
      expect(workflow).toContain("EXPECTED_PR_NUMBER:");
      expect(workflow).toContain("EXPECTED_HEAD_SHA:");
      expect(workflow).toContain("Agent pull request number does not match trusted context");
      expect(workflow).toContain(
        "needs.detection.outputs.detection_success == 'true'",
      );
    }
    expect(selfHeal).toContain("correlation_id:");
    expect(selfHeal).toContain("head_sha:");
    expect(selfHeal).toContain("pre-agent-steps:");
    expect(selfHeal).toContain("Restore trusted agent instructions");
    expect(selfHeal).toContain("Verify dispatched PR head");
  });

  it.each(["code-review", "qa-test-plan", "security-review", "trading-safety-review"])(
    "requires strict detection in the compiled %s before publishing a verdict", (id) => {
      const { jobs } = parse(read(`.github/workflows/${id}.lock.yml`));
      const steps = jobs.detection.steps.filter(
        (step: { env?: Record<string, string> }) => step.env?.GH_AW_DETECTION_CONTINUE_ON_ERROR !== undefined,
      );
      expect(steps.length).toBeGreaterThan(0);
      for (const step of steps) expect(step.env.GH_AW_DETECTION_CONTINUE_ON_ERROR).toBe("false");
      expect(jobs.detection["continue-on-error"]).not.toBe(true);
      expect(jobs.create_pr_check.if).toContain("needs.detection.result == 'success'");
      expect(jobs.create_pr_check.if).toContain("needs.detection.outputs.detection_success == 'true'");
      expect(jobs.safe_outputs.if).toContain("needs.detection.result == 'success'");
    },
  );

  // gh-aw skips its PR checkout on workflow_dispatch ("No pull request context
  // available"), so the agent workspace stays on the default branch. A guard that
  // compared the local HEAD to inputs.head_sha could therefore never pass and killed
  // every dispatched review run before it did any work. The guard must resolve the
  // head through the API instead.
  it("verifies a dispatched review head through the API, never the local checkout", () => {
    for (const workflow of [
      codeReview,
      qaReview,
      securityReview,
      tradingSafetyReview,
    ]) {
      expect(workflow).toContain("Verify dispatched PR head");
      expect(workflow).toContain(
        'gh api "repos/${GH_AW_REPOSITORY}/pulls/${EXPECTED_PR_NUMBER}" --jq \'.head.sha\'',
      );
      // Fail closed on a non-numeric target and on any API failure.
      expect(workflow).toContain("set -euo pipefail");
      expect(workflow).toContain("''|*[!0-9]*)");
      // The broken local-tree assertion must not come back.
      expect(workflow).not.toContain(
        'test "$(git rev-parse HEAD)" = "${EXPECTED_HEAD_SHA}"',
      );
    }
  });

  it("automates only exact-SHA dev delivery from main", () => {
    expect(devDeploy).toContain(
      "github.event.workflow_run.head_branch == 'main'",
    );
    expect(devDeploy).toContain('context: "Dev deployment evidence"');
    expect(devDeploy).toContain('environment: "development"');
    expect(devDeploy).toContain("production_environment: false");
  });

  it("isolates dispatched PR validation from the workflow that triggers Azure releases", () => {
    const wrapper = parse(read(".github/workflows/agentic-ci.yml"));
    const shared = parse(ci);
    expect(Object.keys(wrapper.on)).toEqual(["workflow_dispatch"]);
    expect(wrapper.jobs.validate.uses).toBe("./.github/workflows/ci.yml");
    expect(wrapper.jobs.validate.with.head_sha).toBe("${{ inputs.head_sha }}");
    expect(wrapper["cache-mode"]).toBe("read");
    expect(shared.jobs["held-out"]["cache-mode"]).toBe("none");
    const independent = shared.jobs["held-out"].steps;
    expect(independent[0].with.ref).toBe("${{ github.workflow_sha }}");
    expect(independent.at(-1).run).toContain("docker run --rm --network none --read-only --user node");
    expect(independent.at(-1).run).toContain("target=/app/suite,readonly");
    expect(shared.on).toHaveProperty("workflow_call");
    expect(shared.on).not.toHaveProperty("workflow_dispatch");
    expect(parse(devDeploy).on.workflow_run.workflows).toEqual([shared.name]);
    expect(wrapper.name).not.toEqual(shared.name);
    const producer = wrapper.jobs["publish-dispatched-evidence"];
    expect(producer.needs).toBe("validate");
    expect(producer.steps[0].env.QUALITY_RESULT).toBe("${{ needs.validate.outputs.quality }}");
    expect(producer.steps[0].env.POSTGRES_RESULT).toBe("${{ needs.validate.outputs.postgres }}");
    expect(producer.steps[1].with.name).toBe("factory-receipt-${{ inputs.head_sha }}-${{ github.run_attempt }}");
    expect(shared.jobs["publish-dispatched-evidence"]).toBeUndefined();
    for (const job of ["quality", "postgres", "harness-integrity"]) {
      const gate = shared.jobs[job].steps.find((step: { name: string }) => step.name?.startsWith("Verify dispatched") || step.name?.startsWith("Verify the dispatched"));
      expect(gate.if).toBe("inputs.head_sha != ''");
      expect(gate.run).toContain('test "$(git rev-parse HEAD)" = "${EXPECTED_HEAD_SHA}"');
    }
    for (const job of ["held-out", "harness-integrity"]) {
      expect(shared.on.workflow_call.outputs.quality.value).toContain(`jobs.${job}.result == 'success'`);
      expect(shared.jobs[job].permissions).toEqual({ contents: "read" });
    }
  });

  it("gates automatic disabled production releases on verified development and factory activation", () => {
    const triggerBlock = prodDeploy.slice(
      prodDeploy.indexOf("on:"),
      prodDeploy.indexOf("concurrency:"),
    );

    expect(triggerBlock).toContain("workflow_dispatch:");
    expect(triggerBlock).toContain("workflow_run:");
    expect(triggerBlock).toContain('workflows: ["Azure deploy dev"]');
    expect(prodDeploy).toContain("resolveProductionInvocation");
    expect(prodDeploy).toContain("assertProductionFactoryMode");
    expect(prodDeploy).toContain("expectedRunId: Number(process.env.TRIGGERED_DEVELOPMENT_RUN_ID)");
    expect(prodDeploy).toContain("expectedRunAttempt: Number(process.env.TRIGGERED_DEVELOPMENT_RUN_ATTEMPT)");
    expect(prodDeploy).toContain("environment: production-promotion");
    expect(prodDeploy).toContain("environment: production-deploy");
    expect(prodDeploy).not.toMatch(/--set-string-param rolloutMode=(paper|shadow)/);
  });

  it("requires owned native paper production for the goal-authorized full canary", () => {
    expect(fullE2e).toContain("factory:goal-approved");
    expect(fullE2e).toContain("factory-mode:active");
    expect(fullE2e).toContain("isAutonomousGoal");
    expect(fullE2e).not.toContain("latestHumanLabelEvent");
    expect(fullE2e).not.toContain("FACTORY_CANARY_GOAL");
    expect(fullE2e).toContain("factory-queue-controller.yml");
    expect(fullE2e).toContain("factory:done");
    expect(fullE2e).toContain("inspectProductionDelivery");
    expect(fullE2e).toContain("verifyPersistedAssignmentProvenance");
    expect(fullE2e).toContain("correlatePullRequests");
    expect(fullE2e).toContain("resolveFactoryMode");
    expect(fullE2e).toContain("releaseSha: pull.merge_commit_sha");
    expect(fullE2e).not.toContain("search.issuesAndPullRequests");
    expect(fullE2e).not.toContain("listCommitStatusesForRef");
    expect(fullE2e).toContain("factory-full-heartbeat.md");
    expect(fullE2e).toContain("REQUESTED_AT");
    expect(fullE2e).not.toContain("azure-deploy-prod");
    expect(fullE2e).not.toContain("addLabels");
  });

  it("constrains the canary to the enrolled same-repository docs path", () => {
    expect(e2e).not.toContain("if: github.repository ==");
    expect(e2e).toContain(
      "CANARY_PATH: docs/e2e/factory-heartbeat.md",
    );
    expect(e2e).toContain(
      "title: `[docs-sync] Agentic SDLC E2E ${mode} canary`",
    );
    expect(e2e).toContain('"agentic-factory"');
    expect(e2e).toContain('"docs-sync"');
    expect(e2e).toContain('"agentic-automerge"');
    expect(e2e).toContain("enablePullRequestAutoMerge");
    expect(e2e).toContain('workflow_id: "agentic-pr-reconciler.yml"');
  });

  it.each([
    "Quality and evidence gates",
    "PostgreSQL migrations and execution",
    "Agentic code review",
  ])("asserts the required %s context", (contextName) => {
    expect(e2e).toContain(`"${contextName}"`);
  });

  it("asserts merge and always cleans up the branch and failed PR", () => {
    expect(e2e).toContain("pull.merged_at");
    expect(e2e).toContain("readyForAutoMerge");
    expect(e2e).toContain("headIsStable");
    expect(e2e).toContain("autoMergeEnabledAt");
    expect(e2e).toContain(
      "merged before required contexts were verified",
    );
    expect(e2e.indexOf("readyForAutoMerge")).toBeLessThan(
      e2e.indexOf("enablePullRequestAutoMerge"),
    );
    expect(e2e.indexOf('status: "in_progress"')).toBeLessThan(
      e2e.indexOf("enablePullRequestAutoMerge"),
    );
    expect(e2e).not.toContain("github.rest.checks.create");
    expect(e2e).not.toContain("createCommitStatus");
    expect(e2e).toContain("checks: read");
    expect(e2e).toContain("if: always()");
    expect(e2e).toContain(
      "CANARY_BRANCH: agentic-e2e/${{ github.run_id }}-${{ github.run_attempt }}",
    );
    expect(e2e).toContain('state: "closed"');
    expect(e2e).toContain("github.rest.git.deleteRef");
  });

  it("wires the deterministic self-heal marker through review and repair", () => {
    const marker = "<!-- agentic-e2e:self-heal -->";

    expect(codeReview).toContain(marker);
    expect(codeReview).toContain("failing `Agentic code review` check");
    expect(selfHeal).toContain(marker);
    expect(selfHeal).toContain("remove only that marker");
    expect(e2e).toContain(marker);
    expect(e2e).toContain('message.includes("[self-heal]")');
    expect(e2e).toContain("selfHealCommits.length <= 2");
    expect(e2e).toContain("agentic-identity.cjs");
    expect(e2e).toContain("isResolvedCopilotActor");
  });

  it("allows only trusted factory bots to activate manual code review", () => {
    expect(codeReview).toContain(
      'bots: ["github-actions[bot]"]',
    );
  });

  it("keeps specialist escalation independent from the code-review result", () => {
    expect(codeReview).toContain(
      "Adding a specialist label does not fail this check",
    );
    expect(codeReview).toContain(
      "the deterministic merge policy independently requires the corresponding specialist check",
    );
    expect(codeReview).not.toContain(
      "Set the check to `failure` for any required fix, unresolved correctness concern, or specialist escalation.",
    );
  });

  it("requires trusted-bot specialist checks for high-risk PRs", () => {
    for (const workflow of [securityReview, tradingSafetyReview]) {
      expect(workflow).toContain(
        'bots: ["github-actions[bot]"]',
      );
      expect(workflow).toContain("create-pr-check:");
      expect(workflow).toContain("For every pull request");
    }
    expect(securityReview).toContain("CHECK_NAME: Security review");
    expect(tradingSafetyReview).toContain(
      "CHECK_NAME: Trading safety review",
    );
    expect(reconciler).toContain("Security Review");
    expect(reconciler).toContain("Trading Safety Review");
  });

  it("computes Opportunity Discovery mission WIP strictly from standing-goal sub-issues", () => {
    const discovery = read(".github/workflows/opportunity-discovery.md");
    expect(discovery).toContain("pre-agent-steps:");
    expect(discovery).toContain("GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues");
    expect(discovery).toContain("/tmp/gh-aw/mission-wip.json");
    expect(discovery).toContain("openNonBlockedOpportunityCount");
    expect(discovery).toContain("gh issue list --label opportunity");
  });
});
