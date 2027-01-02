---
description: QA workflow for test plans, regression gaps, and acceptance validation.
run-name: "${{ inputs.correlation_id || 'QA Test Plan' }}"
concurrency:
  # Filtered events must reach the native skipped-job inventory, not cancel another run.
  group: qa-verification-${{ inputs.head_sha || github.event.pull_request.number || github.event.issue.number || inputs.target || github.ref }}-${{ github.event.action == 'labeled' && github.event.label.name != 'needs-qa' && github.run_id || 'review' }}
  job-discriminator: ${{ github.run_id }}
  cancel-in-progress: true
on:
  bots: ["github-actions[bot]"]
  workflow_dispatch:
    inputs:
      target:
        description: Issue, PR, or feature to test
        required: false
        type: string
      head_sha:
        description: Exact pull request head to verify
        required: false
        type: string
      correlation_id:
        description: Reconciler run correlation
        required: false
        type: string
  issues:
    types: [labeled]
    names: [needs-qa]
  pull_request:
    types: [labeled, synchronize]
    names: [needs-qa]
if: >-
  github.event_name != 'pull_request' || github.event.action == 'labeled' ||
  (github.event.action == 'synchronize' && !github.event.pull_request.draft &&
   github.event.pull_request.base.ref == github.event.repository.default_branch &&
   contains(github.event.pull_request.labels.*.name, 'needs-qa') &&
   !contains(github.event.pull_request.labels.*.name, 'agentic-automerge') &&
   !contains(github.event.pull_request.labels.*.name, 'blocked') &&
   !contains(github.event.pull_request.labels.*.name, 'self-heal-exhausted'))
permissions:
  contents: read
  issues: read
  pull-requests: read
  checks: read
  actions: read
  copilot-requests: write
imports:
  - .github/agents/qa-engineer.md
  - .github/workflows/shared/review-context.md
env:
  AZURE_OPENAI_ENDPOINT: https://stub.openai.azure.com
  AZURE_OPENAI_API_KEY: stub
  AZURE_OPENAI_DEPLOYMENT_NAME: claude-sonnet-stub
  CDP_API_KEY_NAME: stub
  CDP_API_KEY_PRIVATE_KEY: stub
  DATABASE_URL: postgresql://stub:stub@localhost:5432/stub
  POSTHOG_API_KEY: phc_stub
  CRON_SECRET: stub
  ADMIN_PASSWORD: stub
  ADMIN_SESSION_SECRET: stub
tools:
  github:
    mode: gh-proxy
    toolsets: [default]
  bash:
    - npm ci
    - npm run lint
    - npm run typecheck:scripts
    - npm run build
    - npm test -- --ci
network:
  allowed: [defaults, node]
safe-outputs:
  add-comment:
    max: 1
    hide-older-comments: true
  create-issue:
    title-prefix: "[qa-gap] "
    labels: [agentic-factory, needs-qa]
    max: 5
    deduplicate-by-title: 1
  jobs:
    create-pr-check:
      description: Create the QA verification check on the reviewed PR head.
      runs-on: ubuntu-latest
      if: needs.agent.result == 'success' && needs.detection.result == 'success' && needs.detection.outputs.detection_success == 'true'
      inputs:
        pull_request_number:
          description: Pull request number that was reviewed
          required: true
          type: string
        head_sha:
          description: Exact 40-character pull request head SHA that was reviewed
          required: true
          type: string
        conclusion:
          description: Check conclusion
          required: true
          type: string
        title:
          description: Check title
          required: true
          type: string
        summary:
          description: Markdown check summary
          required: true
          type: string
      permissions:
        checks: write
        pull-requests: read
      env:
        CHECK_NAME: QA verification
        EXPECTED_PR_NUMBER: ${{ github.event.pull_request.number || inputs.target }}
        EXPECTED_HEAD_SHA: ${{ github.event.pull_request.head.sha || inputs.head_sha }}
      steps:
        - name: Create PR-head check
          uses: actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3 # v9
          with:
            script: |
              const fs = require("node:fs");
              const data = JSON.parse(
                fs.readFileSync(process.env.GH_AW_AGENT_OUTPUT, "utf8"),
              );
              const items = (data.items || []).filter(
                (item) => item.type === "create_pr_check",
              );
              if (items.length !== 1) {
                core.setFailed(`Expected exactly one create_pr_check item; found ${items.length}`);
                return;
              }
              const item = items[0];
              const pullNumber = Number(process.env.EXPECTED_PR_NUMBER);
              const expectedHeadSha = process.env.EXPECTED_HEAD_SHA || "";
              const validConclusions = new Set([
                "success",
                "failure",
                "neutral",
                "cancelled",
                "skipped",
                "timed_out",
                "action_required",
              ]);
              if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
                core.setFailed("Trusted pull request context is unavailable");
                return;
              }
              if (Number(item.pull_request_number) !== pullNumber) {
                core.setFailed("Agent pull request number does not match trusted context");
                return;
              }
              if (
                typeof item.head_sha !== "string" ||
                !/^[0-9a-f]{40}$/.test(item.head_sha)
              ) {
                core.setFailed("head_sha must be a lowercase 40-character SHA");
                return;
              }
              if (!validConclusions.has(item.conclusion)) {
                core.setFailed(`Invalid conclusion: ${item.conclusion}`);
                return;
              }
              if (
                typeof item.title !== "string" ||
                item.title.length === 0 ||
                item.title.length > 256 ||
                typeof item.summary !== "string" ||
                item.summary.length === 0 ||
                item.summary.length > 65535
              ) {
                core.setFailed("title or summary is empty or exceeds GitHub limits");
                return;
              }
              const { data: pull } = await github.rest.pulls.get({
                owner: context.repo.owner,
                repo: context.repo.repo,
                pull_number: pullNumber,
              });
              const trustedHeadSha = expectedHeadSha || pull.head.sha;
              if (
                pull.head.sha !== trustedHeadSha ||
                item.head_sha !== trustedHeadSha
              ) {
                core.setFailed(
                  `PR #${pullNumber} head does not match trusted reviewed SHA`,
                );
                return;
              }
              const { data: published } = await github.rest.checks.create({
                owner: context.repo.owner,
                repo: context.repo.repo,
                name: process.env.CHECK_NAME,
                head_sha: trustedHeadSha,
                status: "completed",
                conclusion: item.conclusion,
                completed_at: new Date().toISOString(),
                details_url: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`,
                output: {
                  title: item.title,
                  summary: item.summary,
                },
              });
              fs.writeFileSync(require("node:path").join(process.env.RUNNER_TEMP, "receipt.json"), JSON.stringify({
                schemaVersion: 1, runId: Number(process.env.GITHUB_RUN_ID),
                runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
                pullNumber, headSha: trustedHeadSha,
                checks: [{ id: published.id, name: process.env.CHECK_NAME, conclusion: item.conclusion }],
              }));
        - name: Preserve trusted verdict receipt
          uses: actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a # v7.0.1
          with:
            name: factory-receipt-${{ env.EXPECTED_HEAD_SHA }}-${{ github.run_attempt }}
            path: ${{ runner.temp }}/receipt.json
            if-no-files-found: error
            retention-days: 7
  noop:
    report-as-issue: false
max-ai-credits: 5000
max-daily-ai-credits: 20000
timeout-minutes: 25
pre-agent-steps:
  - name: Wait for current maintenance PR CI
    if: ${{ github.event_name == 'pull_request' && !contains(github.event.pull_request.labels.*.name, 'agentic-automerge') }}
    uses: actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3 # v9
    with:
      script: |
        const { pull_request: pr, repository } = context.payload;
        const { data: policy } = await github.rest.repos.getContent({
          ...context.repo, ref: pr.base.sha, path: ".github/agentic-policy.json",
        });
        const { merge, labels } = JSON.parse(Buffer.from(policy.content, "base64").toString("utf8"));
        const gates = merge.requiredContexts.filter((name) => name !== merge.reviewCheck);
        if (!gates.length) throw new Error("Missing trusted CI requirements.");
        for (let attempt = 0; attempt < 40; attempt++) {
          const { data } = await github.rest.actions.listWorkflowRuns({
            ...context.repo, workflow_id: "ci.yml", event: "pull_request", head_sha: pr.head.sha, per_page: 100,
          });
          if (data.workflow_runs.length !== data.total_count) throw new Error("Incomplete maintenance CI history.");
          const run = data.workflow_runs.filter((item) =>
            item.event === "pull_request" && item.path === ".github/workflows/ci.yml" &&
            item.head_sha === pr.head.sha && item.head_repository?.id === repository.id &&
            item.pull_requests?.some((ref) => ref.number === pr.number &&
              ref.head.sha === pr.head.sha && ref.base.sha === pr.base.sha)
          ).sort((a, b) => b.id - a.id)[0];
          if (run?.status === "completed") {
            if (run.conclusion !== "success") throw new Error(`Maintenance CI ${run.id} did not pass.`);
            const { data: inventory } = await github.rest.actions.listJobsForWorkflowRunAttempt({
              ...context.repo, run_id: run.id, attempt_number: run.run_attempt, per_page: 100,
            });
            if (inventory.jobs.length !== inventory.total_count) throw new Error("Incomplete maintenance CI inventory.");
            const jobs = gates.map((name) => {
              const matches = inventory.jobs.filter((job) => job.name === name);
              const [job] = matches;
              if (matches.length !== 1 || job.head_sha !== pr.head.sha ||
                  job.run_id !== run.id || job.run_attempt !== run.run_attempt ||
                  job.status !== "completed" || job.conclusion !== "success") {
                throw new Error("Missing successful exact-head CI jobs.");
              }
              return { name, id: job.id, conclusion: job.conclusion };
            });
            const { data: current } = await github.rest.pulls.get({ ...context.repo, pull_number: pr.number });
            const requested = new Set(current.labels.map((item) => item.name));
            if (current.state !== "open" || current.draft || current.head.sha !== pr.head.sha ||
                current.base.sha !== pr.base.sha || !requested.has("needs-qa") || requested.has(labels.autoMerge) ||
                labels.mergeBlocking.some((name) => requested.has(name))) throw new Error("Maintenance PR changed during CI.");
            require("node:fs").writeFileSync("/tmp/gh-aw/qa-ci.json", JSON.stringify({
              pr: pr.number, base: pr.base.sha, head: pr.head.sha,
              run: run.id, attempt: run.run_attempt, jobs,
            }), { flag: "wx" });
            core.info(`Verified maintenance CI ${run.id}:${run.run_attempt} for ${pr.head.sha}.`);
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 15000));
        }
        throw new Error("Timed out waiting for exact-head maintenance CI.");
  - name: Materialize the exact dispatched QA head
    if: ${{ github.event_name == 'workflow_dispatch' && inputs.head_sha != '' }}
    env:
      GH_TOKEN: ${{ github.token }}
      EXPECTED_PR_NUMBER: ${{ inputs.target }}
      EXPECTED_HEAD_SHA: ${{ inputs.head_sha }}
      GH_AW_REPOSITORY: ${{ github.repository }}
      TRUSTED_WORKFLOW_SHA: ${{ github.sha }}
    run: |
      set -euo pipefail
      case "${EXPECTED_PR_NUMBER}" in ''|*[!0-9]*) exit 1 ;; esac
      if ! printf '%s' "${EXPECTED_HEAD_SHA}" | grep -Eq '^[0-9a-f]{40}$'; then exit 1; fi
      actual="$(gh api "repos/${GH_AW_REPOSITORY}/pulls/${EXPECTED_PR_NUMBER}" --jq '.head.sha')"
      test "${actual}" = "${EXPECTED_HEAD_SHA}"
      git show "${TRUSTED_WORKFLOW_SHA}:.github/scripts/restore-trusted-agent-instructions.cjs" > "${RUNNER_TEMP}/restore-qa-instructions.cjs"
      git -c credential.helper= -c 'credential.helper=!gh auth git-credential' fetch --no-tags --depth=1 origin "refs/pull/${EXPECTED_PR_NUMBER}/head"
      test "$(git rev-parse FETCH_HEAD)" = "${EXPECTED_HEAD_SHA}"
      git checkout --detach "${EXPECTED_HEAD_SHA}"
  - name: Restore trusted agent instructions
    if: ${{ github.event.pull_request || (github.event_name == 'workflow_dispatch' && inputs.head_sha != '') }}
    env:
      TRUSTED_WORKFLOW_SHA: ${{ github.event.pull_request.base.sha || github.sha }}
      REVIEW_CONTEXT_PR: ${{ github.event.pull_request.number || inputs.target }}
    run: |
      if [ "${GITHUB_EVENT_NAME}" = "workflow_dispatch" ] && [ -f "${RUNNER_TEMP}/restore-qa-instructions.cjs" ]; then
        node "${RUNNER_TEMP}/restore-qa-instructions.cjs"
      else
        node .github/scripts/restore-trusted-agent-instructions.cjs
      fi
  - name: Verify dispatched PR head
    if: ${{ github.event_name == 'workflow_dispatch' && inputs.head_sha != '' }}
    env:
      GH_TOKEN: ${{ github.token }}
      GH_AW_REPOSITORY: ${{ github.repository }}
      EXPECTED_PR_NUMBER: ${{ inputs.target }}
      EXPECTED_HEAD_SHA: ${{ inputs.head_sha }}
    run: |
      set -euo pipefail
      case "${EXPECTED_PR_NUMBER}" in
        ''|*[!0-9]*)
          echo "Dispatched target '${EXPECTED_PR_NUMBER}' is not a pull-request number." >&2
          exit 1
          ;;
      esac
      actual="$(gh api "repos/${GH_AW_REPOSITORY}/pulls/${EXPECTED_PR_NUMBER}" --jq '.head.sha')"
      if [ "${actual}" != "${EXPECTED_HEAD_SHA}" ]; then
        echo "PR #${EXPECTED_PR_NUMBER} head is now ${actual}, not the dispatched ${EXPECTED_HEAD_SHA}." >&2
        exit 1
      fi
      echo "Verified PR #${EXPECTED_PR_NUMBER} head is still ${EXPECTED_HEAD_SHA}."
---

# QA Test Plan

Create a test plan for an issue or perform a current-head QA verification for a
pull request.

## Task

- Map requirements and changed files to expected behavior.
- Identify missing unit, integration, route, guardrail, and regression tests.
- Resolve the target from the triggering item or `target` input. For a manually
  dispatched PR, verify the checked-out PR head matches the `head_sha` input.
- Agent instruction files in the workspace are restored from the trusted base;
  inspect proposed `AGENTS.md` changes through the PR diff.
- For a PR, obtain its base SHA and exact reviewed head SHA from GitHub REST
  metadata via `gh api`, matching the head to the trigger or dispatched SHA.
  Do not substitute the checkout's synthetic merge commit or a branch guess.
- Review the complete committed merge-base-to-head diff. Resolve the merge base
  from those verified commits or GitHub's compare API, then use
  `git diff <merge_base_sha> <head_sha> --` and
  `git show <head_sha>:<path>` for relevant committed content. REST file lists
  must be fully paginated; detect omitted/truncated patches and retrieve the
  committed contents needed to finish the review.
- Unqualified `git diff`, `git status`, restored instructions, and on-disk file
  modes are workspace diagnostics, not PR evidence. Before reporting a committed
  mode change, compare `git ls-tree <merge_base_sha> -- <path>` with
  `git ls-tree <head_sha> -- <path>`.
- If the exact revisions or complete authoritative diff cannot be established,
  report an incomplete review and a failing check identifying the missing
  evidence. Missing local history is not an empty diff; do not invent a source
  defect or approve from workspace changes.
- For PRs, inspect the implementation issue, acceptance criteria, diff, required
  CI jobs, tests, and retained evidence.
- On a maintenance PR (native `pull_request` event without `agentic-automerge`,
  labeled or synchronized), first run `cat /tmp/gh-aw/qa-ci.json`. This is the
  pre-agent verification of the required `ci.yml` jobs from the base policy.
  Match the PR number, base and head to current GitHub metadata. Cite the run
  ID, attempt and each job's name, ID and conclusion in the QA check summary.
  Missing, stale, ambiguous, pending or unsuccessful required evidence fails QA.
- For dispatched or enrolled PRs, verify the base policy's required CI contexts
  (excluding the separate review check) on the exact head using the current
  CI attempt. Never substitute another head or an earlier successful attempt.
- Do not use the aggregate check rollup as CI evidence. Unrelated or optional
  pending suites are not missing required CI and do not fail QA.
- Recommend the smallest set of tests needed for confidence.
- For every PR, call `create-pr-check` exactly once with the PR number, exact
  reviewed head SHA, conclusion, title, and summary.
- Set the check to `success` only when the acceptance criteria are covered by
  executable tests/evidence and no material regression gap remains.
- Set the check to `failure` when required coverage is missing, CI evidence is
  incomplete, or verification cannot be completed safely.
- Do not wait for other AI reviews or treat pending specialist reviews as a QA
  defect. The merge controller independently requires those checks. Evaluate
  the acceptance criteria using completed exact-head CI and test evidence.
- Keep the non-lifecycle `needs-qa` requirement label so the reconciler reruns
  QA on every new head. The exact-current-head check, not label removal, clears
  the merge gate.

## Safe outputs

- Use `add-comment` with the QA plan or PR review.
- Use `create-issue` for test gaps that should be tracked separately.
- Use `create-pr-check` for every pull-request result.
- Use `noop` only for a non-PR target with no actionable QA gap.
