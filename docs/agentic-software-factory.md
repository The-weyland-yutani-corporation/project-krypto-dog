# Agentic software factory

The canonical contract is [`specs/factory.md`](../specs/factory.md).
The standing mission, scope, and limits live in
[`.github/agentic-policy.json`](../.github/agentic-policy.json).

## Single primary mission

Evaluate ETH/USDC swing trading using the owner's starting paper capital and
aspirational daily net-profit hypothesis in `autonomy.tradingResearch`.
The requested target is not a guaranteed or credible sustainable income
expectation. Research must report infeasibility and losses honestly, with
fees/slippage, drawdown, out-of-sample results, and cash/ETH benchmarks.
No leverage, capital top-ups, balance resets, or weakened safeguards may
be used to manufacture success.

The queue materializes exactly one matching `factory:autonomous-goal`.
That standing goal drives discovery and engineering priorities; unrelated
legacy goals do not become additional active missions. Source configuration
does not clear the separate hosted emergency pause or prove activation.

## From signal to scheduled paper delivery

```mermaid
flowchart LR
  Policy["Standing repository mission"] --> Goal["Verified bot-owned goal"]
  Signals["Requests, CI and factory incidents, scheduler health"] --> Intake["Bounded intake controller"]
  Goal --> Intake
  Intake --> Triage["Automated triage and approach review"]
  Triage --> Plan["Leaf issues with scope and validation"]
  Plan --> Queue["Queue: dependencies, WIP, daily budget"]
  Queue --> Claim["Owned expiring claim"]
  Claim --> Build["Copilot implementation"]
  Build --> PR["One correlated PR"]
  PR --> Checks["Exact-head CI and specialist reviews"]
  Checks --> Receipts["Immutable trusted-run verdict receipts"]
  Receipts --> Merge["Isolated exact-SHA merge publisher"]
  Merge --> Main["main"]
  Main --> CI["Push-triggered CI"]
  CI --> Dev["Existing development/shadow delivery"]
  Dev --> Prod["Continuous paper rollout"]
  Prod --> Scheduled["Actual scheduled execution and journal"]
  Scheduled --> Done["Lifecycle closes the owned issue"]
  Scheduled --> Monitor["Independent alerts and read-only scheduler health"]
  Monitor --> Signals
  Scheduled -.-> Rehearsal["Canary only: staged PM triage, no shipping"]
  Rehearsal -.-> Intake
  Checks --> Repair["Bounded same-PR repair"]
  Repair --> PR
  Pause["Emergency pause"] -.-> Queue
  Pause -.-> Merge
```

Normal same-repository delivery does not require per-change human approval.
Risk increases automated verification rather than introducing a blanket
human merge gate. Forked PRs are outside this unattended path.

| Owner | Responsibility |
| --- | --- |
| Queue controller | Checks assignment access and the prior release, validates scope/dependencies and budgets, and reserves one claim through delivery. |
| Intake controller | Explicitly dispatches discovery, triage, approach review and planning, including bot-written transitions that GitHub does not replay as workflow events. |
| Backlog promoter | Validates native parentage and complete issue fields before promotion. |
| Lifecycle reconciler | Verifies assignment outcomes and both native assignees, one PR, merge, dev and scheduled paper evidence. Records native failures for intake. |
| PR reconciler | Verifies current-head CI/reviews against immutable receipts and prepares eligible merge targets. |
| Isolated merge publisher | Rechecks emergency mode, head, enrollment, review veto and GitHub mergeability; refreshes behind branches or merges only the verified SHA. |
| Scheduler observer | Rechecks the deployed images, alert, schedule generation and job inventory using the existing protected Azure identity. No Azure writes. |
| MonitorOps | Reports control mode, mission stages and ages, legacy work, quarantines, signal dispositions and release attempts. Never promotes work from a report. |

The dedicated `GH_AW_AGENT_TOKEN` is used by the isolated read-only access
check, GH-AW assignment safe output and trusted merge publisher, never model
steps. It must be a repository-authorized non-`GITHUB_TOKEN` credential
so the resulting merge emits downstream push events. There is no fallback
to silently suppress CI/deployment events. Credential validity and permissions
must be established by actual hosted execution, not inferred from presence.

## Verification and recovery

- A green scheduler with no dispatched work is not delivery evidence.
- A check name, URL, or shared `github-actions` identity alone is not an
  authenticated verdict. The controller verifies the trusted workflow origin
  and its immutable receipt, including head, run attempt, check ID and conclusion.
  The matching controller dispatch receipt binds a random nonce and target;
  copied correlation strings from manual runs or reruns are rejected.
  Automatic controller origins use the exact recorded attempt and unchanged
  initiating identity; a scheduled run's configured actor may be a repository user.
  Manual controller dispatches and another actor's reruns do not mint
  autonomous review authority.
- Reviewers materialize the exact dispatched head before inspecting code.
  Per-target concurrency prevents unrelated PR validations cancelling one another.
  Factory QA requires authenticated receipts from a completed successful
  CI run, not merely a same-name PR check. For non-enrolled maintenance PRs
  targeting the default branch, pushing a new head refreshes requested
  `needs-qa` and `security-review` reviews. QA first waits for the matching
  PR CI attempt and required jobs. Do not toggle labels or reuse a flagged
  result. A detector stop leaves the corresponding verdict missing.
- If detection flags the actor conditional, inspect **Verify review input
  provenance** in the detection job. It compares the original activation to
  the exact prompt files staged for detection and identifies the tool-list
  expansion and actor lines. A successful comparison is not clearance:
  the strict detector and the current-head verdict must both pass.
- Evidence selection ignores later unauthenticated same-name checks, but a
  newer authenticated failing verdict always blocks; older success is not revived.
- Autonomous publication requires verified factory ownership and repeats
  live provenance and scope checks. The docs-sync exception is restricted to
  documentation paths. Arbitrary same-repository labeled PRs are not eligible.
- Autonomous mode does not leave native auto-merge armed for future heads.
  A branch refresh requires fresh verification before merge.
- Discovery and stage retries are bounded. Outstanding work is checked
  independently of UTC-day accounting so midnight cannot duplicate a live stage.
- The emergency control remains fail-closed. Scheduled jobs never clear a pause.
  Activation is human-attested once, or again after an emergency stop; ordinary
  issue/PR delivery does not require repeated human approval.
- Use `Refs #<issue>` and the exact claim marker, not a closing keyword or
  manual closing link. The lifecycle reconciler alone closes the delivered issue.
- Legacy backlog is not silently adopted, reparented, or closed.

## Restart and proof

1. **Stay paused while investigating.** Read the singleton control's latest
   pause and the issue's native events. Check for an outstanding assignment,
   session or PR. Never recycle a timed-out nonce. A green `noop` is not an
   assignment; failed access must be repaired by the credential owner.
2. **Reconcile production first.** Compare retained recovery and fence evidence
   with actual Azure state. Unknown ownership is a stop, not permission to
   retry. Follow [operations](../specs/operations.md) for protected recovery.
   `paper-database-stopped` means the production database service was stopped
   at observation time. The factory pause does not stop scheduled app jobs.
   The observer cannot start the server. The protected operator release can
   start the existing server after admission; verify ownership, accounting
   and a fresh scheduled execution before treating it as recovered.
   A verified, scheduled paper baseline for current `main` is required; the
   factory cannot perform first activation. Never clear account stops.
3. **Check readiness on protected `main`.** Changes to the assignment worker,
   access check, queue workflow or policy trigger **Read-only assignment
   preflight**. This does not establish release readiness. After a protected
   production rollout, **Factory Scheduler Health** observes the paper schedule.
   Its successful current-main observation automatically starts **Read-only
   factory preflight**, checking assignment access, the latest production
   receipt and fresh scheduler health. Neither path can claim work or resume
   the factory. If an observation is missing or stale, run **Factory Scheduler
   Health** on `main`; **Factory Queue Controller** with `preflight_only=true`
   can also recheck readiness without advancing work. Require a passing full
   preflight for the current SHA before human activation.
4. **Human resume.** Only an operator may apply the single active mode.
   The queue reserves and requests **Agentic Factory Full E2E** once per
   activation, when capacity and budget permit. It admits the new heartbeat,
   not a stale canary or unrelated backlog. Never replay an uncertain request.
   Follow the run summary from issue and claim through checked PR head, exact
   merge, dev and continuous paper attempts, and observed scheduled execution.
5. **Verify the return path.** The canary routes a tagged observation through
   actual PM triage with writes staged. Replaying it must not create duplicate
   work. The rehearsal closes as `not_planned`. A passing shipping leg alone
   does not release the pilot hold. Inspect any blocker, keep the stop in
   place and use a reviewed revert for a faulty controller change.

Ordinary deliveries require no per-change human approval within the
[standing governance contract](../specs/governance.md). A platform-required
approval, a human veto or missing proof is never bypassed. Development and
production remain permanently paper-only.

See [`agentic-workflows-map.md`](./agentic-workflows-map.md) for the generated
source/trigger inventory.
