# Factory

- The standing `autonomy` mission in `.github/agentic-policy.json` authorizes
  same-repository idea-to-main delivery without per-change human approval.
  Its bot-created goal must match the policy body, scope, and milestone exactly.
- The queue controller creates that goal once, owns claims, and dispatches at
  most one implementation per pass. Assignment limits reset at midnight UTC;
  WIP does not reset. Missing or malformed claim timestamps consume budget.
- A separate trusted job tests the dedicated assignment identity, pinned bot,
  repository capability and publisher read access before claims. A successful
  read is not proof of write access. `preflight_only` additionally checks the
  current release baseline. Relevant pushes to protected `main` check access;
  a successful current-main scheduler observation triggers the full preflight.
  Neither event, nor a preflight-only dispatch, can run the mutating queue job.
- Admission is serialized through delivery, not just PR creation. New claims
  and competing publications wait for lifecycle delivery states to clear and
  for native paper evidence and a recent scheduler observation for current
  `main`. Recheck the base before merging. Monitoring and bounded PM triage
  can continue during this hold, but no additional discovery or planning
  consumes the reserved implementation slot.
- Exactly one `factory-control` issue remains the emergency switch:
  `active`, `shadow`, or `paused`. Missing/ambiguous means paused. The scheduled
  loops never clear a pause. The current activation label requires a human
  timeline event even in autonomous mode; this one-time/resume authorization
  is separate from per-change software approval.
- The intake controller shares the queue's concurrency group. It explicitly
  dispatches discovery, triage, architecture review, and planning so bot-written
  labels do not depend on GitHub event recursion. Discovery is capped at one
  dispatch per UTC day; each issue/stage at two attempts per UTC day. An active
  workflow suppresses duplicate dispatch. Uncertain dispatch is not retried
  within the same pass.
- Native goal relationships, exact allowed paths, closed dependencies, owned
  expiring claims, and unique assignment/PR provenance remain required.
  Legacy issues are not silently adopted into the standing mission.
- The assignment worker accepts a fresh, bot-dispatched claim on `main` only.
  Recheck the ticket and trusted nonce before execution. Match the run by
  claim nonce, original/triggering identities, attempt and claim window.
  A failed worker, conflicting dispatch or green no-op blocks and pauses;
  a successful, unstaged assignment request still needs both native assignees
  and their matching events within the lease. Never repeat an uncertain write.
- Enroll one in-scope PR. An empty draft is not a proposed change. Only an
  enrolled draft with verified ownership, a matching committed head and a
  terminal native Copilot finish can be marked ready. Respect an intentional
  conversion back to draft. Readiness never satisfies review. A platform-held
  controller dispatch is an operator blocker, not permission to approve it.
- Risk selects automated verification. Routine changes require quality,
  migrations, and code review; sensitive/boundary changes add QA and applicable
  security/trading-safety checks. Boundary risk alone does not require a human.
  Malformed or missing evidence never authorizes merge.
  GH-AW filters label events after GitHub admits workflow concurrency.
  Unrelated labels use run-specific groups so they cannot cancel a requested
  specialist review, or each other, before the skipped jobs are recorded.
  A cancelled run with no job inventory is still not proof of zero usage.
- On a new head of an unblocked, non-draft, same-repository maintenance PR,
  existing QA and security requirements trigger fresh reviews without label
  churn. On both label and synchronize events, maintenance QA waits for the
  native PR CI attempt and required jobs for that base and head. It cites
  the verified run, attempt and job results, not the aggregate check rollup.
  Unrelated pending suites do not fail QA or waive independent merge gates.
  Code review, QA and security validate rendered GitHub context before model
  execution and keep strict detection before publication. They also compare
  the detector's staged prompt, template and import tree with a separate copy
  of the original activation. The verifier locates the native actor after
  the compiler's tool-list expansion and supplies a field map, not a verdict.
  No detector input or result is rewritten. Never reuse a flagged output.
  Maintenance checks do not replace controller dispatch receipts for enrolled PRs.
- PR reviewers establish the exact base/head revisions and inspect their
  committed merge-base-to-head diff. Restored trusted instructions, synthetic
  merge checkouts, and physical file modes are not evidence of PR changes.
  Mode-change findings require committed tree metadata. Missing history,
  incomplete pagination, or omitted patches must be resolved from authoritative
  data; otherwise the review fails as incomplete, not as an invented source
  defect or a successful empty diff.
- General code review does not duplicate the independently required specialist
  audits or completed exact-head CI. Delegated scopes must not overlap, and
  complete diff coverage and verdict quality remain required. Budget exhaustion
  blocks review; it never authorizes an alternate run, weaker review, or merge.
- The dispatched quality receipt also requires exact-head harness integrity
  and trusted scenarios. The latter exercises the proposed controllers and
  policy with the workflow revision's tests, dependencies and routing corpus.
  Candidate code runs as a non-root user in a read-only, networkless
  container without runner credentials, repository metadata or shared cache.
  Reconciler dispatches use `agentic-ci.yml`, which calls the shared CI
  implementation. Only the ordinary CI workflow is a release trigger;
  dispatching a PR check must not supersede the deployed `main` revision's
  evidence with a skipped deployment wrapper.
- GH-AW v1.2.2 skips its native daily-credit guard for manual `workflow_dispatch`
  without `aw_context` and dispatches carrying slash/label contexts. Trusted queue,
  intake and PR controllers therefore check recorded credits before claiming work,
  minting a dispatch receipt or requesting an agent run. Limits come from their
  trusted checkout's workflow frontmatter, not a second policy list. The check
  follows GH-AW's rolling 24-hour run-creation window and recorded usage
  threshold; it is not a hard account-billing cap. Complete native run history
  and each run's own immutable `usage` artifact are required. Admission verifies
  the native SHA256, repository/run/head binding, successful usage capture/upload
  steps, and per-component (`agent`, `detection`) AIC usage observations matching
  the pinned compiler contract. Zero usage requires a complete current-attempt
  native job inventory matching the trusted pinned lock, with both model jobs
  (`agent` and `detection`) skipped and no recorded steps. Contradictory model
  or usage artifacts also block zero-usage proof. A skipped run conclusion,
  missing artifact, or unavailable telemetry record alone is not proof. Prior
  reruns remain unprovable because single-attempt archives do not cover prior
  attempts. Native inventories, archives, decompression and usage rows are
  bounded. Missing, malformed, expired or ambiguous evidence fails rather than
  implying zero usage. Every window run is rechecked before an allowed result.
  This verifies complete coverage of native recorded usage, not otherwise
  unreported billing charges. Outstanding runs defer further work, including runs
  older than the credit window. Each workflow is admitted at most once per controller
  pass; uncertain reads or dispatches are not replayed in that pass.
  Credit exhaustion leaves work unclaimed and creates no review receipt or
  repair label. A later scheduled pass rechecks admission without clearing a
  factory pause. An estimated expiry is not authorization to dispatch, and
  independent native triggers are not covered by a distributed budget lock.
- The merge controller verifies immutable verdict receipts from trusted
  workflow runs, then performs a native GitHub merge bound to the exact
  checked SHA. It does not leave a future head armed for auto-merge.
  Review runs also require the controller's immutable dispatch receipt and
  random nonce, with the original and rerun actor verified as the trusted bot.
  GitHub may replace a check's workflow link with a check permalink. Resolve
  the latest matching dispatch since PR creation and match its receipt to
  the native check ID, never a run ID inferred from the displayed link.
  Incomplete dispatch history or a pending newer run cannot authorize merge.
  Controller reruns require the exact recorded attempt and unchanged stable
  initiating identity; another actor's rerun cannot inherit that authorization.
  Labeling an arbitrary PR never grants factory ownership. Publication repeats
  current claim, scope, review and receipt verification before the mutation.
  The workflow identity reads exact-head checks, dispatch and verdict receipts,
  and delivery evidence without fallback to the dedicated publisher. The
  publisher rechecks ownership, pause state, review vetoes and closing links
  with its own credential and performs the SHA-bound merge.
  GitHub branch protection remains effective. Forks are outside unattended
  same-repository delivery. Explicit review vetoes and emergency stops remain.
- Reconciliation and the isolated merge publisher require native
  `closingIssuesReferences` evidence bound to the repository, PR identity,
  and exact head. Both keyword-derived and manually linked associations are
  included; body references, negation, and review receipts cannot substitute
  for a complete empty native connection. Nonempty, missing, malformed,
  partial, inaccessible, or mismatched evidence blocks publication, records
  a PR comment and the existing blocking label, and fails the controller
  operation. Reporting failures also fail closed; an existing block is not
  automatically cleared.
  The publisher repeats this read with its own credential immediately before
  its SHA-bound merge, after the other final checks. Squash title and message
  contain only controller-generated text and the checked PR number/head,
  never PR or original-commit text. GitHub does not atomically bind association
  reads to the merge mutation: an association change after the last read
  remains a race. These checks do not prove operational restoration or
  replace lifecycle-owned issue completion after deployment evidence.
- Repairs are capped and restricted to the existing issue scope. Exhausted or
  unsafe work is reported rather than deleting tests or weakening checks.
- Exact-SHA development/deployment evidence is separate from a successful
  merge. Production rollout is not proven by local tests or a merged PR.
  Development and production are permanently paper-only. The lifecycle
  reconciler requires immutable native development evidence before
  `factory:deployed-dev`, then exact-merge paper-production and actual
  scheduled-run evidence before completion. Green commit statuses,
  disabled releases, mutation-free deferrals and labels alone cannot close
  an issue.
- Production delivery verifies the latest native run/attempt, all required
  jobs, bounded immutable receipt archives, the admitted development attempt
  and the receipt-bound native production Deployment. Missing, expired,
  ambiguous or superseded evidence fails closed; an older successful run
  cannot substitute for the latest attempt.
- Production failure recovery includes pre-promotion cutover and backup failures,
  not just failed activation. A persisted original-source context and bounded
  retained intent precede recovery mutation. Only a verified owned source or
  candidate may be disabled; required fence completion uses fresh signed proof
  in the existing deployment Environment. Mixed/unknown state stays explicitly
  retained and a mutation-free deferral stays untouched. Recovery receipts never
  convert a failed workflow into successful delivery or authorize factory resume.
  Schema-2 promotion evidence binds the new recovery job inventory; historical
  schema-1 evidence must still match its own exact inventory.
- A verified mutation-free continuous-production deferral may use the bounded
  retry policy in `.github/agentic-policy.json`. The controller consumes a
  native, claim/PR/SHA-bound comment ledger before dispatching the existing
  production workflow in `continuous` mode. It rechecks ownership, scope,
  main, native production and active factory state. Changed or pending
  attempts suppress duplicate dispatch. An uncertain write/dispatch is not
  replayed; failed, disabled and first-activation outcomes are not automatic
  retry authority. Exhaustion, unsafe evidence and the configured missing-
  production deadline block the issue and pause the factory.
- Completion rechecks the current claim, assignment, unique PR, allowed
  paths, exact merge and native delivery evidence, including after its audit
  comment. One native issue update applies `closed/completed` and
  `factory:done` together; the audit comment is intent, not completion.
  GitHub reads and the final mutation are not a distributed transaction.
- The bounded full canary changes only its heartbeat, requires the exact
  run link/time in the merged file, and independently verifies the same
  native production proof and final ownership before accepting closure.
  It does not dispatch production or activate a paused factory. These
  source controls do not assert that commissioning or the canary has run.
- After a human activation, reserve the first implementation for the current
  full canary. The queue persists dispatch intent against the native human
  label event before requesting one pilot. An uncertain dispatch never
  authorizes a retry. A later scheduled canary may let already owned work drain.
  Verify the publisher, merge message, checked head, immutable reviews and
  continuous (not operator) delivery. The full canary additionally requires
  a fresh, matching native scheduler observation and one staged PM result.
  Release normal admission only after both legs pass for this activation.
- A rehearsal is a tagged report under the goal, not an implementation or a
  production incident. Use the regular intake and PM worker, but persist one
  dispatch intent and force staged safe outputs. Require a single staged
  comment outcome, no assignment or planning children, and a replay that finds
  the same record. Close it `not_planned`, never `factory:done`. A failure
  retains the stop; starting again does not reuse a partial claim.
- Native factory and deployment failures use a trusted run/attempt identity,
  grouped by workflow and failure class. Repeats update one incident. CI Doctor
  retains its CI route and new GitHub requests use PM triage. A pause permits
  recording observations but never advancing a delivery. Exclude reports,
  control records, detection-flagged issues and rehearsals from promotion,
  implementation and publication. Treat every signal as untrusted input.