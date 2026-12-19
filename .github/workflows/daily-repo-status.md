---
description: Daily MonitorOps factory status report focused on throughput, aging, and blocked work for existing issues and PRs. Runs the deterministic collector first and never creates new feature scope.
on:
  workflow_dispatch:
  schedule: daily
permissions:
  contents: read
  issues: read
  pull-requests: read
  actions: read
  checks: read
  copilot-requests: write
tools:
  github:
    mode: gh-proxy
    toolsets: [default]
  cache-memory:
    retention-days: 90
  bash:
    - "cat /tmp/gh-aw/factory-health.json"
network: defaults
pre-agent-steps:
  - name: Restore trusted MonitorOps source
    uses: actions/checkout@9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0 # v7.0.0
    with:
      ref: ${{ github.event.repository.default_branch }}
      persist-credentials: false
  - name: Set up collector Node.js
    uses: actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e # v6.4.0
    with:
      node-version-file: .nvmrc
  - name: Install pinned MonitorOps CLI
    uses: github/gh-aw-actions/setup-cli@53d0749e19424a918acd82b4d140264ce48f2f14 # v1.2.2
    with:
      version: v1.2.2
  - name: Collect and validate MonitorOps snapshot
    env:
      GH_TOKEN: ${{ github.token }}
    run: timeout 10m node scripts/agentic/prepare-monitor-ops.cjs daily
safe-outputs:
  update-issue:
    target: "*"
  create-issue:
    title-prefix: "[factory-status] "
    labels: [agentic-factory, report]
    allowed-labels: [agentic-factory, report]
    max: 1
    deduplicate-by-title: 1
    close-older-issues: true
    expires: 7d
  mentions: false
  allowed-github-references: []
  noop:
    report-as-issue: false
max-ai-credits: 5000
max-daily-ai-credits: 20000
---

# Daily Repo Status (MonitorOps)

Concise daily factory status for Project Krypto: throughput, issue aging, and
blocked work for **existing** issues and PRs only. A deterministic collector
gathers the data first; you only summarize it. Do **not** create, suggest, or
scope new feature issues.

## Steps

### 1. Read the validated snapshot

The trusted pre-agent step has already collected and validated
`/tmp/gh-aw/factory-health.json` using the pinned CLI and read-only GitHub token.
Read that file. Do not run collectors or other data-gathering commands.

### 2. Decide whether to report

- If `materialState.changed` is `false`, call `noop` with a one-line reason
  (no material change since the last published status) and stop.
- Otherwise, update the canonical open `[factory-status]` issue when it exists;
  use `create-issue` only when absent.

### 3. Write the report

Keep it concise and grounded only in the snapshot. Use `###`/`####` headings and
GitHub alerts (`> [!NOTE]`, `> [!WARNING]`). No emoji, no invented numbers.

#### Required sections

- **Throughput** — `issues.openedInWindow`, `issues.closedInWindow`, and
  `issues.netOpened`; flag under `> [!WARNING]` when `netOpened` is positive.
- **WIP and aging** — `issues.staleWip` (with ages) and actionable-opportunity
  WIP (`issues.openActionableOpportunities`) versus the cap (`issues.wipCap`).
- **Blocked work** — `issues.blocked`.
- **Open PRs** — grouped by `pullRequests.byReviewState` and
  `pullRequests.byCheckState`.
- **Failing workflows** — any workflow in `workflows[]` whose `usage.conclusions`
  include failures, or a `thresholds.breaches` entry. Zero-run workflows are not
  failures.
- **Delivery** — lead with `delivery.mode`, `blocker`, `scheduler` and the latest
 development, production and full-canary attempt (`delivery.latest`). Show
 `delivery.mission` stage counts, sampled age, last transition, quarantines,
 signal dispositions and legacy ready work separately. A ready label is not
 eligibility. Do not count rehearsals or green scheduler ticks as deliveries.
 Report missing or truncated evidence explicitly.

### 4. Embed the state-hash marker

End the issue body with the material-state marker on its own line:

```
<!-- factory-state-hash: MATERIAL_STATE_HASH -->
```

Replace `MATERIAL_STATE_HASH` with `materialState.hash` from the snapshot.

## Rules

- Use snapshot data only; never speculate or generate new feature scope.
- Report existing-work changes only. Threshold breaches belong to the weekly
  governance report; here just note them briefly and link nothing.
- Collection and JSON validation failures stop the agent job and use GH-AW's
  failure reporting. If you cannot read the prepared snapshot, call
  `missing_data` and stop; never use `noop` for missing data or fabricate metrics.
- Do not add GitHub references, backlinks, or @mentions.
