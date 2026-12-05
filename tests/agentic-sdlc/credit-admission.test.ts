import fs from "node:fs";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { listSourceWorkflowIds } from "../../scripts/agentic/frontmatter";
import { archiveText } from "./receipt-archive-fixture";
import { creditFixture, CREDIT_CACHE_FILE, CREDIT_NOW } from "./credit-admission-fixture";

interface Decision {
  allowed: boolean;
  reason: string;
  total?: number;
  limit?: number;
  retryAfter: string | null;
}

const credit = jest.requireActual<{
  WINDOW_MS: number;
  readWorkflowCreditLimits(workflow: string): { perRun: number; perDay: number };
  readCreditCache(text: string, runs: object[]): Array<{ id: number; createdAt: string; credits: number }>;
  budgetDecision(usage: Array<{ id: number; createdAt: string; credits: number }>, limits: { perDay: number }): Decision;
  createCreditAdmission(input: ReturnType<typeof creditFixture>["input"]): (workflow: string) => Promise<Decision>;
}>("../../.github/scripts/agentic-credit-admission.cjs");
const receipts = jest.requireActual<{
  readSingleFileArchive(data: Buffer, filename: string, maxSize?: number): string;
  readReceiptArchive(data: Buffer): unknown;
}>("../../.github/scripts/agentic-receipt.cjs");

function admit(fixture: ReturnType<typeof creditFixture>) {
  return credit.createCreditAdmission(fixture.input)(fixture.workflow);
}

describe("trusted workflow credit limits", () => {
  it("reads the owner-configured limits without changing them", () => {
    expect(credit.readWorkflowCreditLimits("code-review.lock.yml")).toEqual({ perRun: 5000, perDay: 20000 });
    expect(credit.readWorkflowCreditLimits("trading-safety-review.lock.yml")).toEqual({ perRun: 5000, perDay: 20000 });
    expect(credit.readWorkflowCreditLimits("implement-ticket.lock.yml")).toEqual({ perRun: 5000, perDay: 20000 });
  });

  it("applies the requested limits to every source workflow", () => {
    const workflows = listSourceWorkflowIds().map((id) => `${id}.lock.yml`);
    expect(workflows).toHaveLength(18);
    for (const workflow of workflows) {
      const limits = credit.readWorkflowCreditLimits(workflow);
      expect(limits).toEqual({ perRun: 5000, perDay: 20000 });
    }
  });

  it.each(["../code-review.lock.yml", "code-review.md", "ci.yml", "code-review.lock.yml/extra"])(
    "rejects a noncanonical policy path: %s", (workflow) => {
      expect(() => credit.readWorkflowCreditLimits(workflow)).toThrow("exact agentic workflow");
    },
  );

  it.each([
    "max-daily-ai-credits: 0",
    "max-daily-ai-credits: -1",
    "max-daily-ai-credits: 1k",
    "max-daily-ai-credits: 9007199254740992",
    "max-daily-ai-credits: 5000\nmax-daily-ai-credits: 10000",
  ])("fails closed on invalid or ambiguous literal limits: %s", (daily) => {
    const read = jest.spyOn(fs, "readFileSync").mockReturnValue(`---\nmax-ai-credits: 1500\n${daily}\n---\n`);
    try {
      expect(() => credit.readWorkflowCreditLimits("code-review.lock.yml")).toThrow("max-daily-ai-credits");
    } finally {
      read.mockRestore();
    }
  });

  it("requires frontmatter rather than accepting a budget mentioned in the prompt", () => {
    const read = jest.spyOn(fs, "readFileSync").mockReturnValue("max-daily-ai-credits: 5000");
    try {
      expect(() => credit.readWorkflowCreditLimits("code-review.lock.yml")).toThrow("frontmatter");
    } finally {
      read.mockRestore();
    }
  });
});

describe("bounded native credit ledger", () => {
  it("reads the native JSONL file without weakening receipt.json validation", () => {
    const text = '{"run_id":1,"aic":3.5,"timestamp":"2026-10-25T14:01:00Z"}\n';
    const zip = archiveText(text, CREDIT_CACHE_FILE);
    expect(receipts.readSingleFileArchive(zip, CREDIT_CACHE_FILE)).toBe(text);
    expect(() => receipts.readReceiptArchive(zip)).toThrow("entry");
  });

  it("retains the original receipt size limit while allowing a bounded credit ledger", () => {
    const text = "x".repeat(65537);
    expect(() => receipts.readReceiptArchive(archiveText(text))).toThrow("entry");
    expect(receipts.readSingleFileArchive(archiveText(text, CREDIT_CACHE_FILE), CREDIT_CACHE_FILE, 524288)).toBe(text);
    expect(() => receipts.readSingleFileArchive(archiveText("x", CREDIT_CACHE_FILE), CREDIT_CACHE_FILE, 524289))
      .toThrow("constraints");
  });

  it.each(["../agentic-workflow-usage-cache.jsonl", "wrong.jsonl"])("rejects an unexpected archive path: %s", (filename) => {
    expect(() => receipts.readSingleFileArchive(archiveText("{}", filename), CREDIT_CACHE_FILE)).toThrow("entry");
  });

  it("rejects an oversized declared ledger and mismatched payload length", () => {
    const zip = archiveText("{}", CREDIT_CACHE_FILE);
    const end = zip.length - 22;
    const directory = zip.readUInt32LE(end + 16);
    zip.writeUInt32LE(524289, directory + 24);
    expect(() => receipts.readSingleFileArchive(zip, CREDIT_CACHE_FILE, 524288)).toThrow("entry");
    zip.writeUInt32LE(3, directory + 24);
    expect(() => receipts.readSingleFileArchive(zip, CREDIT_CACHE_FILE, 524288)).toThrow("length mismatch");
  });

  it("bounds actual decompression rather than trusting a small declared size", () => {
    const zip = archiveText("{}", CREDIT_CACHE_FILE);
    const name = Buffer.from(CREDIT_CACHE_FILE);
    const directory = zip.readUInt32LE(zip.length - 22 + 16);
    const payload = deflateRawSync(Buffer.from("x".repeat(524289)));
    const local = Buffer.from(zip.subarray(0, 30));
    const central = Buffer.from(zip.subarray(directory, directory + 46));
    local.writeUInt16LE(8, 8);
    central.writeUInt16LE(8, 10);
    local.writeUInt32LE(payload.length, 18);
    central.writeUInt32LE(payload.length, 20);
    const end = Buffer.from(zip.subarray(zip.length - 22));
    end.writeUInt32LE(local.length + name.length + payload.length, 16);
    const bomb = Buffer.concat([local, name, payload, central, name, end]);
    expect(() => receipts.readSingleFileArchive(bomb, CREDIT_CACHE_FILE, 524288)).toThrow();
  });

  it.each([
    { aic: -1 }, { aic: "12" }, { aic: null }, { aic: Number.MAX_VALUE },
    { timestamp: "invalid" }, { timestamp: "2026-10-24T00:00:00Z" },
    { timestamp: "2026-10-26T00:00:00Z" }, { run_id: 999 },
    { extra: "untrusted" },
  ])("rejects malformed or unbound ledger data: %j", (change) => {
    const fixture = creditFixture();
    fixture.addRun(12);
    const text = JSON.stringify({ ...fixture.entries[0], ...change });
    expect(() => credit.readCreditCache(text, fixture.runs)).toThrow();
  });

  it("rejects duplicates and missing current-attempt usage", () => {
    const fixture = creditFixture();
    fixture.addRun(12);
    const row = JSON.stringify(fixture.entries[0]);
    expect(() => credit.readCreditCache(`${row}\n${row}`, fixture.runs)).toThrow("duplicate");
    expect(() => credit.readCreditCache("", fixture.runs)).toThrow("complete");
    fixture.runs[0].run_attempt = 2;
    expect(() => credit.readCreditCache(row, fixture.runs)).toThrow("current-attempt");
  });
});

describe("complete own-run native credit evidence", () => {
  it.each(listSourceWorkflowIds())("supports the pinned native job contract for %s", async (id) => {
    const fixture = creditFixture(`${id}.lock.yml`);
    fixture.addRun(0, { conclusion: "skipped" });
    expect(await admit(fixture)).toMatchObject({ allowed: true, total: 0, limit: 20000 });
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("sums each rolling-window run's own immutable usage artifact independently across agent and detection", async () => {
    const fixture = creditFixture("code-review.lock.yml", "o/r", "2026-10-26T19:24:57.636Z");
    fixture.addRun(2101.3861249999995, {
      id: 40239760655, created_at: "2026-10-25T22:20:00Z", updated_at: "2026-10-25T22:32:22Z",
    }, 10.5);
    fixture.addRun(1440.0716, {
      id: 40243295833, created_at: "2026-10-25T23:00:00Z", updated_at: "2026-10-25T23:19:16Z",
    }, 0);
    fixture.addRun(106.4775, {
      id: 40266888701, created_at: "2026-10-26T04:01:03Z", updated_at: "2026-10-26T04:06:11Z",
    }, 2.25);
    const decision = await admit(fixture);
    expect(decision).toMatchObject({ allowed: true, limit: 20000, retryAfter: null });
    expect(decision.total).toBeCloseTo(3660.685225, 6);
    expect(fixture.api.downloadArtifact).toHaveBeenCalledTimes(3);
    expect(fixture.api.listJobsForWorkflowRunAttempt).toHaveBeenCalledWith(expect.objectContaining({
      run_id: 40266888701, attempt_number: 1, per_page: 100, page: 1,
    }));
  });

  it("supports fallback agent_usage.jsonl/json and retry upload steps in v1.2.2", async () => {
    const fixture = creditFixture();
    const run = fixture.addRun(15);
    const conclusion = fixture.jobs.get(run.id)!.find((job) => job.name === "conclusion")!;
    const primary = conclusion.steps.find((step) => step.name === "Upload usage artifact")!;
    primary.conclusion = "failure";
    conclusion.steps.push({
      name: "Retry upload usage artifact", number: 12, status: "completed", conclusion: "success",
      started_at: primary.started_at, completed_at: primary.completed_at,
    });
    const detection = fixture.jobs.get(run.id)!.find((job) => job.name === "detection")!;
    detection.conclusion = "skipped";
    detection.steps = [];
    fixture.setUsage(run.id, {
      "aw_info.json": JSON.stringify({ run_id: run.id }),
      "agent_usage.jsonl": `${JSON.stringify({ provider: "copilot", ai_credits: 15 })}\n`,
    });
    expect(await admit(fixture)).toMatchObject({ allowed: true, total: 15 });
  });

  it("uses complete native non-execution proof for the skipped/no-artifact Trading Safety shape", async () => {
    const fixture = creditFixture("trading-safety-review.lock.yml", "o/r", "2026-10-26T19:24:57.636Z");
    fixture.addRun(12, {
      id: 40239760619, created_at: "2026-10-25T22:20:00Z", updated_at: "2026-10-25T22:32:22Z",
    });
    const skipped = fixture.addRun(0, {
      id: 40274547693, conclusion: "skipped",
      created_at: "2026-10-26T05:30:06Z", updated_at: "2026-10-26T05:30:07Z",
    });
    for (const job of fixture.jobs.get(skipped.id)!) {
      // Native skipped jobs can report completion one second before their synthetic start.
      job.started_at = "2026-10-26T05:30:07Z";
      job.completed_at = "2026-10-26T05:30:06Z";
    }
    expect(fixture.jobs.get(skipped.id)).toHaveLength(7);
    expect(fixture.artifacts.get(skipped.id)).toEqual([]);
    expect(await admit(fixture)).toMatchObject({ allowed: true, total: 12 });
    expect(fixture.api.downloadArtifact).toHaveBeenCalledTimes(1);
  });

  it("accepts a recorded zero only when the complete inventory proves both model jobs skipped", async () => {
    const fixture = creditFixture();
    const run = fixture.addRun(0);
    for (const job of fixture.jobs.get(run.id)!) {
      if (["agent", "detection"].includes(job.name)) {
        job.conclusion = "skipped";
        job.steps = [];
      }
    }
    fixture.setUsage(run.id, { "aw_info.json": JSON.stringify({ run_id: run.id }) });
    expect(await admit(fixture)).toMatchObject({ allowed: true, total: 0 });
  });

  it("does not infer zero from a skipped run conclusion or unavailable/zero usage record", async () => {
    const fixture = creditFixture();
    const run = fixture.addRun(0);
    await expect(admit(fixture)).rejects.toThrow("native execution evidence");
    fixture.setUsage(run.id, {
      "agent_usage.jsonl": '{"provider":"unknown"}\n',
      "detection/token_usage.jsonl": '{"ai_credits_this_response":0}\n',
    });
    await expect(admit(fixture)).rejects.toThrow("no complete AIC observations");
    run.conclusion = "skipped";
    fixture.artifacts.set(run.id, []);
    await expect(admit(fixture)).rejects.toThrow("own-run native usage artifact");
  });

  it.each(["agent", "detection"])("rejects a %s artifact that contradicts skipped model jobs", async (name) => {
    const fixture = creditFixture();
    const run = fixture.addRun(0, { conclusion: "skipped" });
    const artifact = fixture.setUsage(run.id, { "aw_info.json": JSON.stringify({ run_id: run.id }) });
    artifact.name = name;
    await expect(admit(fixture)).rejects.toThrow("conflict with native non-execution");
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("counts a failed run when its native usage capture and own archive are complete", async () => {
    const fixture = creditFixture();
    const run = fixture.addRun(123, { conclusion: "failure" });
    fixture.jobs.get(run.id)!.find((job) => job.name === "agent")!.conclusion = "failure";
    expect(await admit(fixture)).toMatchObject({ allowed: true, total: 123 });
  });

  it("rejects missing own-run usage archive, mismatched aw_info run_id, and conflicting request_ids", async () => {
    const fixture = creditFixture();
    const older = fixture.addRun(10);
    const newer = fixture.addRun(20);
    fixture.artifacts.set(older.id, []);
    await expect(admit(fixture)).rejects.toThrow("own-run native usage artifact");

    fixture.setUsage(older.id, {
      "aw_info.json": JSON.stringify({ run_id: newer.id }),
      "agent/token_usage.jsonl": '{"request_id":"r1","ai_credits_this_response":10}\n',
      "detection/token_usage.jsonl": '{"request_id":"d1","ai_credits_this_response":0}\n',
    });
    await expect(admit(fixture)).rejects.toThrow("does not match its run");

    fixture.setUsage(older.id, {
      "aw_info.json": JSON.stringify({ run_id: older.id }),
      "agent/token_usage.jsonl": '{"request_id":"r1","ai_credits_this_response":10}\n{"request_id":"r1","ai_credits_this_response":12}\n',
      "detection/token_usage.jsonl": '{"request_id":"d1","ai_credits_this_response":0}\n',
    });
    await expect(admit(fixture)).rejects.toThrow("conflicting entries");
  });

  it("rejects usage files that contradict skipped detection or missing component evidence", async () => {
    const fixture = creditFixture();
    const run = fixture.addRun(10);
    fixture.setUsage(run.id, {
      "aw_info.json": JSON.stringify({ run_id: run.id }),
      "agent/token_usage.jsonl": '{"request_id":"r1","ai_credits_this_response":10}\n',
    });
    await expect(admit(fixture)).rejects.toThrow("missing detection component evidence");

    const detection = fixture.jobs.get(run.id)!.find((job) => job.name === "detection")!;
    detection.conclusion = "skipped";
    detection.steps = [];
    fixture.setUsage(run.id, {
      "aw_info.json": JSON.stringify({ run_id: run.id }),
      "agent/token_usage.jsonl": '{"request_id":"r1","ai_credits_this_response":10}\n',
      "detection/token_usage.jsonl": '{"request_id":"d1","ai_credits_this_response":1}\n',
    });
    await expect(admit(fixture)).rejects.toThrow("skipped detection job");
  });

  it.each(["success", "skipped"])("rejects unprovable reruns even when this attempt is %s", async (conclusion) => {
    const fixture = creditFixture();
    fixture.addRun(10, { run_attempt: 2, conclusion });
    await expect(admit(fixture)).rejects.toThrow("current-attempt");
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it.each([
    { id: 0 }, { run_id: 999 }, { run_attempt: 2 }, { head_sha: "b".repeat(40) },
    { name: "unrecognized" }, { status: "in_progress" }, { conclusion: null },
  ])("rejects foreign, ambiguous or incomplete native job evidence: %j", async (change) => {
    const fixture = creditFixture();
    const run = fixture.addRun(0, { conclusion: "skipped" });
    Object.assign(fixture.jobs.get(run.id)![0], change);
    await expect(admit(fixture)).rejects.toThrow("Native credit jobs");
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("rejects omitted agent jobs, duplicate jobs and truncated native job inventories", async () => {
    const fixture = creditFixture();
    const run = fixture.addRun(0, { conclusion: "skipped" });
    const jobs = fixture.jobs.get(run.id)!;
    fixture.api.listJobsForWorkflowRunAttempt.mockResolvedValue({
      data: { total_count: jobs.length - 1, jobs: jobs.filter((job) => job.name !== "agent") },
    });
    await expect(admit(fixture)).rejects.toThrow("job inventory");
    fixture.api.listJobsForWorkflowRunAttempt.mockResolvedValue({
      data: { total_count: jobs.length, jobs: [...jobs.slice(1), jobs[1]] },
    });
    await expect(admit(fixture)).rejects.toThrow("Native credit jobs");
    fixture.api.listJobsForWorkflowRunAttempt.mockResolvedValue({
      data: { total_count: 101, jobs },
    });
    await expect(admit(fixture)).rejects.toThrow("job inventory");
  });

  it("rejects non-execution claims with recorded job steps or an unskipped detection job", async () => {
    const fixture = creditFixture();
    const run = fixture.addRun(0, { conclusion: "skipped" });
    const jobs = fixture.jobs.get(run.id)!;
    jobs[0].steps = [{
      name: "unexpected", number: 1, status: "completed", conclusion: "success",
      started_at: run.created_at, completed_at: run.updated_at,
    }];
    await expect(admit(fixture)).rejects.toThrow("Native credit jobs");
    jobs[0].steps = [];
    jobs.find((job) => job.name === "detection")!.conclusion = "success";
    await expect(admit(fixture)).rejects.toThrow("own-run native usage artifact");
  });

  it.each([
    ["agent", "Parse token usage for step summary"],
    ["agent", "Upload agent artifacts"],
    ["detection", "Parse threat detection token usage for step summary"],
    ["conclusion", "Download agent output artifact"],
    ["conclusion", "Collect usage artifact files"],
    ["conclusion", "Upload usage artifact"],
  ])("requires successful %s capture: %s", async (jobName, stepName) => {
    const fixture = creditFixture();
    const run = fixture.addRun(10);
    const job = fixture.jobs.get(run.id)!.find((candidate) => candidate.name === jobName)!;
    const step = job.steps.find((candidate) => candidate.name === stepName)!;
    step.conclusion = "failure";
    await expect(admit(fixture)).rejects.toThrow(`successful ${stepName}`);
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("rejects missing, duplicated and out-of-run producer steps", async () => {
    const fixture = creditFixture();
    const run = fixture.addRun(10);
    const job = fixture.jobs.get(run.id)!.find((candidate) => candidate.name === "conclusion")!;
    const collect = job.steps.find((step) => step.name === "Collect usage artifact files")!;
    job.steps = job.steps.filter((step) => step !== collect);
    await expect(admit(fixture)).rejects.toThrow("successful Collect");
    job.steps.push(collect, { ...collect, number: 99 });
    await expect(admit(fixture)).rejects.toThrow("successful Collect");
    job.steps.pop();
    collect.started_at = "2026-10-24T00:00:00Z";
    await expect(admit(fixture)).rejects.toThrow("successful Collect");
  });

  it("allows only the native second-precision upload timestamp tolerance", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    fixture.artifact.updated_at = "2026-10-25T14:00:57.999Z";
    expect(await admit(fixture)).toMatchObject({ allowed: true, total: 10 });
    fixture.artifact.updated_at = "2026-10-25T14:00:58.000Z";
    await expect(admit(fixture)).rejects.toThrow("upload step");
  });

  it("bounds the parsed cache row inventory before accepting a ledger", () => {
    const rows = Array.from({ length: 5001 }, (_, index) =>
      JSON.stringify({ run_id: index + 1, aic: 1, timestamp: CREDIT_NOW }));
    expect(() => credit.readCreditCache(rows.join("\n"), [])).toThrow("row bound");
  });

  it("requires digest-verified archive bytes, not just a correctly named artifact", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    const bytes = fixture.archives.get(fixture.artifact.id)!;
    bytes[35] ^= 1;
    await expect(admit(fixture)).rejects.toThrow("digest or size");
  });

  it("rejects a partial or oversized artifact inventory rather than searching an unbounded history", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    for (const total_count of [2, 101]) {
      fixture.api.listWorkflowRunArtifacts.mockResolvedValue({ data: { total_count, artifacts: [fixture.artifact] } });
      await expect(admit(fixture)).rejects.toThrow("artifact inventory");
    }
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("rechecks older runs as well as the latest run after reading evidence", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    fixture.addRun(20);
    const original = fixture.api.listWorkflowRuns.getMockImplementation()!;
    let reads = 0;
    fixture.api.listWorkflowRuns.mockImplementation(async (params) => {
      if (params.created && ++reads === 2) fixture.runs[0].run_attempt = 2;
      return original(params);
    });
    expect(await admit(fixture)).toMatchObject({ allowed: false, reason: "credit-history-changed" });
  });
});

describe("controller credit admission", () => {
  it("admits empty native history without inventing a usage artifact", async () => {
    const fixture = creditFixture();
    expect(await admit(fixture)).toEqual({
      allowed: true, reason: "within-recorded-budget", total: 0, limit: 20000, retryAfter: null,
    });
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
    expect(fixture.api.listWorkflowRuns).toHaveBeenCalledWith(expect.objectContaining({
      created: ">=2026-10-24T15:00:00.000Z",
    }));
  });

  it("accepts exact-threshold usage using the pinned native admission semantics", async () => {
    const fixture = creditFixture();
    for (let index = 0; index < 4; index += 1) fixture.addRun(5000);
    expect(await admit(fixture)).toMatchObject({ allowed: true, total: 20000, limit: 20000 });
  });

  it("defers over-budget work with the exact creation-time expiry, not midnight", async () => {
    const fixture = creditFixture();
    fixture.addRun(5000, { created_at: "2026-10-25T04:59:25Z", updated_at: "2026-10-25T05:15:57Z" });
    for (let index = 0; index < 4; index += 1) fixture.addRun(5000);
    expect(await admit(fixture)).toEqual({
      allowed: false, reason: "rolling-credit-limit", total: 25000, limit: 20000,
      retryAfter: "2026-10-26T04:59:25.001Z",
    });
    expect(fixture.core.info).toHaveBeenCalledWith(expect.stringContaining("No dispatch was admitted"));
  });

  it("preserves historical budget math and admits that ledger under the new limit", () => {
    const usage = [
      ["2026-10-25T02:50:10Z", 353.95733750000005],
      ["2026-10-25T03:53:08Z", 94.10592500000001],
      ["2026-10-25T04:59:25Z", 1515.0713875],
      ["2026-10-25T06:10:15Z", 1501.7251375000003],
      ["2026-10-25T06:47:38Z", 1502.3575],
      ["2026-10-25T08:48:03Z", 31.588162500000003],
      ["2026-10-25T09:35:06Z", 1512.9756250000003],
    ] satisfies Array<[string, number]>;
    const runs = usage.map(([createdAt, credits], id) => ({ id, createdAt, credits }));
    const result = credit.budgetDecision(runs, { perDay: 5000 });
    expect(result.allowed).toBe(false);
    expect(result.total).toBeCloseTo(6511.781075, 6);
    expect(result.retryAfter).toBe("2026-10-26T04:59:25.001Z");
    expect(credit.budgetDecision(runs, credit.readWorkflowCreditLimits("code-review.lock.yml"))).toMatchObject({
      allowed: true, limit: 20000, retryAfter: null,
    });
  });

  it("rechecks naturally on a later pass without retrying within the same pass", async () => {
    const fixture = creditFixture();
    fixture.addRun(20001);
    const first = credit.createCreditAdmission(fixture.input);
    expect((await first(fixture.workflow)).allowed).toBe(false);
    const reads = fixture.api.listWorkflowRuns.mock.calls.length;
    expect((await first(fixture.workflow)).allowed).toBe(false);
    expect(fixture.api.listWorkflowRuns).toHaveBeenCalledTimes(reads);
    const later = credit.createCreditAdmission({
      ...fixture.input, now: new Date(Date.parse(fixture.runs[0].created_at) + credit.WINDOW_MS + 1).toISOString(),
    });
    expect((await later(fixture.workflow)).allowed).toBe(true);
  });

  it("does not admit two unobserved runs of the same workflow in one pass", async () => {
    const fixture = creditFixture();
    const check = credit.createCreditAdmission(fixture.input);
    expect((await check(fixture.workflow)).allowed).toBe(true);
    const reads = fixture.api.listWorkflowRuns.mock.calls.length;
    expect(await check(fixture.workflow)).toMatchObject({ allowed: false, reason: "already-admitted-this-pass" });
    expect(fixture.api.listWorkflowRuns).toHaveBeenCalledTimes(reads);
    expect(fixture.core.info).toHaveBeenCalledWith(expect.stringContaining("already-admitted-this-pass"));
  });

  it.each(["queued", "in_progress", "waiting", "pending", "requested"])(
    "defers %s runs, even when created before the credit window", async (status) => {
      const fixture = creditFixture();
      fixture.addRun(0, { status, created_at: "2026-10-23T00:00:00Z" });
      expect(await admit(fixture)).toMatchObject({ allowed: false, reason: "usage-pending" });
      expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
    },
  );

  it("does not treat an unfinished recent run as zero usage", async () => {
    const fixture = creditFixture();
    fixture.addRun(0, { status: "in_progress" });
    expect(await admit(fixture)).toMatchObject({ allowed: false, reason: "usage-pending" });
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("detects a new run between the ledger read and final admission", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    const original = fixture.api.listWorkflowRuns.getMockImplementation()!;
    fixture.api.listWorkflowRuns.mockImplementation(async (params) => {
      if (params.per_page === 1 && !params.status) fixture.addRun(0, { status: "queued" });
      return original(params);
    });
    expect(await admit(fixture)).toMatchObject({ allowed: false, reason: "usage-pending" });
  });

  it("detects an old run starting after the outstanding-run reads", async () => {
    const fixture = creditFixture();
    fixture.addRun(0, { created_at: "2026-10-23T00:00:00Z" });
    const original = fixture.api.listWorkflowRuns.getMockImplementation()!;
    fixture.api.listWorkflowRuns.mockImplementation(async (params) => {
      const response = await original(params);
      if (params.per_page === 1 && !params.status) {
        response.data.workflow_runs = response.data.workflow_runs.map((run) => ({ ...run, status: "queued" }));
      }
      return response;
    });
    expect(await admit(fixture)).toMatchObject({ allowed: false, reason: "usage-pending" });
  });

  it("rejects a final latest run that regresses outside the observed window", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    const original = fixture.api.listWorkflowRuns.getMockImplementation()!;
    fixture.api.listWorkflowRuns.mockImplementation(async (params) => {
      const response = await original(params);
      if (params.per_page === 1 && !params.status) {
        response.data.workflow_runs = response.data.workflow_runs.map((run) => ({
          ...run, id: run.id - 1, created_at: "2026-10-23T00:00:00Z",
        }));
      }
      return response;
    });
    expect(await admit(fixture)).toMatchObject({ allowed: false, reason: "credit-history-changed" });
  });

  it("detects changed attempts or completion metadata before dispatch", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    const original = fixture.api.listWorkflowRuns.getMockImplementation()!;
    fixture.api.listWorkflowRuns.mockImplementation(async (params) => {
      const response = await original(params);
      if (params.per_page === 1 && !params.status) {
        response.data.workflow_runs = response.data.workflow_runs.map((run) => ({ ...run, run_attempt: 2 }));
      }
      return response;
    });
    expect(await admit(fixture)).toMatchObject({ allowed: false, reason: "credit-history-changed" });
  });

  it.each([
    { expired: true }, { size_in_bytes: 2097153 }, { id: 0 }, { workflow_run: { id: 9999 } },
    { digest: null }, { digest: `sha256:${"g".repeat(64)}` },
    { workflow_run: { id: 100, repository_id: 99, head_repository_id: 7, head_sha: "a".repeat(40) } },
    { workflow_run: { id: 100, repository_id: 7, head_repository_id: 99, head_sha: "a".repeat(40) } },
    { workflow_run: { id: 100, repository_id: 7, head_repository_id: 7, head_sha: "b".repeat(40) } },
    { created_at: "2026-10-24T00:00:00Z" }, { updated_at: "2026-10-26T00:00:00Z" },
  ])("rejects invalid own-run usage provenance: %j", async (change) => {
    const fixture = creditFixture();
    fixture.addRun(10);
    Object.assign(fixture.artifact, change);
    await expect(admit(fixture)).rejects.toThrow("usage artifact");
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("refuses missing or ambiguous artifacts rather than looking for an older success", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    fixture.api.listWorkflowRunArtifacts.mockResolvedValue({ data: { total_count: 0, artifacts: [] } });
    await expect(admit(fixture)).rejects.toThrow("unique own-run");
    fixture.api.listWorkflowRunArtifacts.mockResolvedValue({
      data: { total_count: 2, artifacts: [fixture.artifact, { ...fixture.artifact, id: 902 }] },
    });
    await expect(admit(fixture)).rejects.toThrow("unique own-run");
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("reports artifact transport failures without exposing signed URLs", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    fixture.api.downloadArtifact.mockRejectedValue(new Error("https://example.invalid/private?sig=secret"));
    await expect(admit(fixture)).rejects.toThrow(/^Native credit usage download failed; no dispatch is admitted\.$/);
  });

  it("does not retry an uncertain API read within the controller pass", async () => {
    const fixture = creditFixture();
    fixture.api.listWorkflowRuns.mockRejectedValue(new Error("native API unavailable"));
    const check = credit.createCreditAdmission(fixture.input);
    await expect(check(fixture.workflow)).rejects.toThrow("native API unavailable");
    expect(await check(fixture.workflow)).toMatchObject({ allowed: false, reason: "credit-admission-unresolved" });
    expect(fixture.api.listWorkflowRuns).toHaveBeenCalledTimes(1);
  });

  it.each([
    { id: 0 }, { workflow_id: 0 }, { run_attempt: 0 }, { path: ".github/workflows/other.lock.yml" },
    { repository: { full_name: "foreign/repo" } }, { status: "unknown" },
    { created_at: "invalid" }, { updated_at: "2026-10-24T00:00:00Z" },
  ])("rejects invalid or foreign run metadata: %j", async (change) => {
    const fixture = creditFixture();
    fixture.addRun(10);
    Object.assign(fixture.runs[0], change);
    // Deliver invalid timestamps as API data rather than filtering them out in the fixture.
    if (change.created_at === "invalid") {
      fixture.api.listWorkflowRuns.mockResolvedValue({ data: { total_count: 1, workflow_runs: fixture.runs } });
    }
    await expect(admit(fixture)).rejects.toThrow();
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("paginates the whole bounded window instead of counting just the first page", async () => {
    const fixture = creditFixture();
    for (let index = 0; index < 101; index += 1) fixture.addRun(200);
    expect(await admit(fixture)).toMatchObject({ allowed: false, total: 20200 });
    expect(fixture.api.listWorkflowRuns).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
  });

  it("rejects oversized, truncated or changing native history", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    fixture.api.listWorkflowRuns.mockResolvedValue({ data: { total_count: 1001, workflow_runs: fixture.runs } });
    await expect(admit(fixture)).rejects.toThrow("bound");
    fixture.api.listWorkflowRuns.mockResolvedValue({ data: { total_count: 2, workflow_runs: fixture.runs } });
    await expect(admit(fixture)).rejects.toThrow("pagination");
    fixture.api.listWorkflowRuns.mockResolvedValue({ data: { total_count: 0, workflow_runs: fixture.runs } });
    await expect(admit(fixture)).rejects.toThrow("incomplete");
  });

  it("rejects invalid controller clocks", () => {
    const fixture = creditFixture();
    expect(() => credit.createCreditAdmission({ ...fixture.input, now: "invalid" })).toThrow("timestamps");
    expect(new Date(CREDIT_NOW).toISOString()).toBe(CREDIT_NOW);
  });

  it("requires one native workflow identity across the full usage window", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    fixture.addRun(10, { workflow_id: 99 });
    await expect(admit(fixture)).rejects.toThrow("mixes workflow identities");
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("requires one native repository identity across the full usage window", async () => {
    const fixture = creditFixture();
    fixture.addRun(10);
    fixture.addRun(10, { repository: { id: 99, full_name: "o/r" } });
    await expect(admit(fixture)).rejects.toThrow("mixes repository identities");
    expect(fixture.api.downloadArtifact).not.toHaveBeenCalled();
  });

  it("places the credit gate before the autonomous dispatch receipt", () => {
    const source = fs.readFileSync(path.join(__dirname, "../../.github/scripts/agentic-pr-reconciler.cjs"), "utf8");
    const dispatch = source.slice(source.indexOf("const dispatchForPullRequest ="));
    expect(dispatch).toContain("await admitCredits(workflowId)");
    expect(dispatch).toContain("await onDispatch(record)");
    expect(dispatch.indexOf("await admitCredits(workflowId)")).toBeLessThan(dispatch.indexOf("createDispatchRecord("));
    expect(dispatch.indexOf("await onDispatch(record)")).toBeLessThan(dispatch.indexOf("await dispatch(workflowId"));
  });
});
