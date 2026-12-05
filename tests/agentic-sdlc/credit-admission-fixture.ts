import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { archiveFiles } from "./receipt-archive-fixture";

export const CREDIT_NOW = "2026-10-25T15:00:00.000Z";
export const CREDIT_CACHE_FILE = "agentic-workflow-usage-cache.jsonl";
export const USAGE_ARTIFACT_NAME = "usage";

export interface CreditRun {
  id: number;
  workflow_id: number;
  run_attempt: number;
  path: string;
  repository: { id: number; full_name: string };
  head_repository: { id: number };
  head_sha: string;
  status: string;
  conclusion: string;
  created_at: string;
  updated_at: string;
}

export interface CreditStep {
  name: string;
  number: number;
  status: string;
  conclusion: string;
  started_at: string;
  completed_at: string;
}

export interface CreditJob {
  id: number;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  name: string;
  status: string;
  conclusion: string;
  started_at: string;
  completed_at: string;
  steps: CreditStep[];
}

export interface CreditArtifact {
  id: number;
  name: string;
  expired: boolean;
  size_in_bytes: number;
  digest: string;
  created_at: string;
  updated_at: string;
  workflow_run: { id: number; repository_id: number; head_repository_id: number; head_sha: string };
}

export interface CreditEntry {
  run_id: number;
  aic: number;
  timestamp: string;
}

export interface CreditParams {
  owner?: string;
  repo?: string;
  workflow_id?: string;
  status?: string;
  created?: string;
  per_page?: number;
  page?: number;
  run_id?: number;
  attempt_number?: number;
  artifact_id?: number;
  archive_format?: string;
}

export function creditFixture(
  workflow = "code-review.lock.yml",
  repository = "o/r",
  now = CREDIT_NOW,
) {
  const runs: CreditRun[] = [];
  const entries: CreditEntry[] = [];
  const jobs = new Map<number, CreditJob[]>();
  const artifacts = new Map<number, CreditArtifact[]>();
  const archives = new Map<number, Buffer>();
  const lock: { jobs: Record<string, unknown> } = parse(fs.readFileSync(
    path.join(__dirname, "../../.github/workflows", workflow), "utf8",
  ));
  const offset = (run: CreditRun, milliseconds: number) =>
    new Date(Date.parse(run.updated_at) + milliseconds).toISOString();
  const setUsage = (runId: number, files: Record<string, string>) => {
    const run = runs.find((candidate) => candidate.id === runId);
    if (!run) throw new Error("Unknown fixture run.");
    const archive = archiveFiles(files);
    const artifact: CreditArtifact = {
      id: run.id + 800, name: USAGE_ARTIFACT_NAME, expired: false, size_in_bytes: archive.length,
      digest: `sha256:${createHash("sha256").update(archive).digest("hex")}`,
      created_at: offset(run, -3000), updated_at: offset(run, -3000),
      workflow_run: {
        id: run.id, repository_id: run.repository.id,
        head_repository_id: run.head_repository.id, head_sha: run.head_sha,
      },
    };
    artifacts.set(run.id, [artifact]);
    archives.set(artifact.id, archive);
    return artifact;
  };
  const core = { info: jest.fn() };
  const api = {
    listWorkflowRuns: jest.fn(async (input: CreditParams) => {
      let matching = input.workflow_id === workflow ? [...runs] : [];
      if (input.created) {
        const cutoff = Date.parse(input.created.slice(2));
        matching = matching.filter((run) => Date.parse(run.created_at) >= cutoff);
      }
      if (input.status) matching = matching.filter((run) => run.status === input.status);
      matching.sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
      const pageSize = input.per_page ?? 100;
      const start = ((input.page ?? 1) - 1) * pageSize;
      return { data: { total_count: matching.length, workflow_runs: structuredClone(matching.slice(start, start + pageSize)) } };
    }),
    listJobsForWorkflowRunAttempt: jest.fn(async (input: CreditParams) => {
      const matching = jobs.get(input.run_id!) ?? [];
      return { data: { total_count: matching.length, jobs: structuredClone(matching) } };
    }),
    listWorkflowRunArtifacts: jest.fn(async (input: CreditParams) => {
      const matching = artifacts.get(input.run_id!) ?? [];
      return { data: { total_count: matching.length, artifacts: structuredClone(matching) } };
    }),
    downloadArtifact: jest.fn(async (input: CreditParams) => {
      const data = archives.get(input.artifact_id!);
      if (!data) throw new Error("Unknown fixture artifact.");
      return { data: Buffer.from(data) };
    }),
  };
  const [owner, repo] = repository.split("/");
  return {
    workflow, now, runs, entries, jobs, artifacts, archives, setUsage, core, api,
    get artifact() {
      const latest = [...runs].sort((left, right) =>
        Date.parse(right.created_at) - Date.parse(left.created_at))[0];
      const artifact = artifacts.get(latest?.id)?.find((item) => item.name === USAGE_ARTIFACT_NAME);
      if (!artifact) throw new Error("Fixture has no latest usage artifact.");
      return artifact;
    },
    input: { github: { rest: { actions: api } }, owner, repo, core, now },
    addRun(credits: number, overrides: Partial<CreditRun> = {}, detectionCredits = 0) {
      const created = new Date(Date.parse(now) - 3600000 + runs.length * 1000).toISOString();
      const run: CreditRun = {
        id: 100 + runs.length, workflow_id: 9, run_attempt: 1,
        path: `.github/workflows/${workflow}`, repository: { id: 7, full_name: repository },
        head_repository: { id: 7 }, head_sha: "a".repeat(40),
        status: "completed", conclusion: "success", created_at: created,
        updated_at: new Date(Date.parse(created) + 60000).toISOString(),
        ...overrides,
      };
      runs.push(run);
      const skipped = run.conclusion === "skipped";
      const step = (name: string, number: number, start: number, end: number): CreditStep => ({
        name, number, status: "completed", conclusion: "success",
        started_at: offset(run, start), completed_at: offset(run, end),
      });
      jobs.set(run.id, Object.keys(lock.jobs).map((name, index) => ({
        id: run.id * 100 + index, run_id: run.id, run_attempt: run.run_attempt, head_sha: run.head_sha,
        name, status: "completed", conclusion: skipped ? "skipped" : "success",
        started_at: run.created_at, completed_at: run.updated_at,
        steps: skipped ? [] : name === "agent" ? [
          step("Parse token usage for step summary", 40, -22000, -20000),
          step("Upload agent artifacts", 43, -18000, -15000),
        ] : name === "detection" ? [
          step("Parse threat detection token usage for step summary", 18, -14000, -13000),
        ] : name === "conclusion" ? [
          step("Download agent output artifact", 3, -12000, -10000),
          step("Collect usage artifact files", 5, -9000, -8000),
          step("Upload usage artifact", 10, -4000, -3000),
        ] : [],
      })));
      artifacts.set(run.id, []);
      if (!skipped) {
        const entry = { run_id: run.id, aic: credits, timestamp: offset(run, -5000) };
        entries.push(entry);
        setUsage(run.id, {
          "aw_info.json": JSON.stringify({ run_id: run.id, workflow_id: workflow }),
          "agent/token_usage.jsonl": `${JSON.stringify({ request_id: `req-${run.id}-a`, ai_credits_this_response: credits })}\n`,
          "detection/token_usage.jsonl": `${JSON.stringify({ request_id: `req-${run.id}-d`, ai_credits_this_response: detectionCredits })}\n`,
        });
      }
      return run;
    },
  };
}
