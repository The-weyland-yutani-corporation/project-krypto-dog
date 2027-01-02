import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";

const root = path.resolve(__dirname, "../..");
const script = path.join(
  root,
  ".github/scripts/restore-trusted-agent-instructions.cjs",
);
const { verifyReviewContext } = jest.requireActual<{
  verifyReviewContext(prompt: string, env: Record<string, string>): void;
}>(script);

describe("rendered reviewer context", () => {
  const env = {
    GITHUB_ACTOR: "github-actions[bot]", GITHUB_REPOSITORY: "org/repo",
    GITHUB_RUN_ID: "123", GITHUB_EVENT_NAME: "pull_request", REVIEW_CONTEXT_PR: "17",
  };
  const prompt = `<system>
Framework instructions before the context
<github-context>
- **actor**: github-actions[bot]
- **repository**: org/repo
- **workspace**: /home/runner/work/repo/repo
- **pull-request-number**: #17
- **workflow-run-id**: 123
</github-context>
</system>`;

  it("checks the native actor line independently of the preceding framework text", () => {
    expect(() => verifyReviewContext(prompt, env)).not.toThrow();
    expect(() => verifyReviewContext(prompt, { ...env, GITHUB_ACTOR: "other" })).toThrow("activation metadata");
  });

  it.each([
    prompt.replace("#17", "#18"),
    prompt.replace("123", "456"),
    prompt.replace("org/repo", "org/other"),
    prompt.replace("[bot]", "[bot]\nextra line"),
    prompt.replace("[bot]", "[bot]\n- **actor**: other"),
    prompt + prompt,
  ])("rejects drift or ambiguous metadata without echoing the input", (body) => {
    expect(() => verifyReviewContext(body, env)).toThrow(/^Review activation metadata does not match the native GitHub context\.$/);
  });
});

describe.each(["code-review", "qa-test-plan", "security-review"])("%s detector input provenance", (id) => {
  const lock = fs.readFileSync(path.join(root, ".github/workflows", `${id}.lock.yml`), "utf8");
  const { jobs } = parse(lock);
  const step = jobs.detection.steps.find((s: { id?: string }) => s.id === "review_context");
  const run = new Function("require", "process", "core", step.with.script);
  const cli = jobs.activation.steps.find(
    (s: { env?: Record<string, string> }) => s.env?.GH_AW_MCP_CLI_SERVERS_LIST,
  ).env.GH_AW_MCP_CLI_SERVERS_LIST;
  const header = `<system>
Framework instructions
__GH_AW_MCP_CLI_SERVERS_LIST__
<github-context>
{{#if __GH_AW_GITHUB_ACTOR__ }}
- **actor**: __GH_AW_GITHUB_ACTOR__
{{/if}}
</github-context>
</system>
`;
  const system = header.replace("__GH_AW_MCP_CLI_SERVERS_LIST__", cli).replace(
    /\{\{#if [\s\S]+?\{\{\/if\}\}/,
    "- **actor**: reviewer\n- **repository**: org/project\n- **pull-request-number**: #17\n- **workflow-run-id**: 123",
  );
  const user = "Untrusted content stays visible to the detector.";

  function verify(rendered = system, changes: Record<string, string> = {}) {
    const original: Record<string, string> = {
      "system.txt": rendered, "user.txt": user, "prompt.txt": rendered + user,
      "prompt-template.txt": header + user, "prompt-import-tree.json": "{}",
    };
    const staged = { ...original, ...changes };
    const file = (name: string) => (name.startsWith("/temp/review-activation/") ? original : staged)[path.posix.basename(name)];
    const files = {
      lstatSync: (name: string) => ({ isFile: () => true, size: Buffer.byteLength(file(name)) }),
      realpathSync: (name: string) => name,
      readFileSync: (name: string) => Buffer.from(file(name)),
    };
    const setOutput = jest.fn();
    run((module: string) => {
      if (module === "node:path") return path.posix;
      if (module === "node:fs") return files;
      throw new Error("Unexpected verifier dependency");
    }, { env: { RUNNER_TEMP: "/temp", GITHUB_ACTOR: "reviewer", GITHUB_REPOSITORY: "org/project", GITHUB_RUN_ID: "123" } }, { setOutput });
    return JSON.parse(setOutput.mock.calls[0][1]);
  }

  it("maps the actual actor after CLI expansion without copying the surrounding text into the proof", () => {
    const restore = jobs.agent.steps.find((s: { name: string }) => s.name === "Restore trusted agent instructions");
    expect(restore.env.REVIEW_CONTEXT_PR).toBe(
      id === "code-review" ? "${{ github.event.pull_request.number || inputs.pr }}" : "${{ github.event.pull_request.number || inputs.target }}",
    );
    expect(lock).not.toContain("{{#runtime-import .github/workflows/shared/review-context.md}}");
    const detector = jobs.detection.steps.find((s: { id?: string }) => s.id === "detection_agentic_execution");
    expect(detector.env.CUSTOM_PROMPT).toContain("${{ steps.review_context.outputs.fields }}");
    const proof = verify();
    expect(proof).toMatchObject({ nativeActor: "reviewer", actorBytes: 8, toolExpansionLine: 3, templateActorLine: 6, renderedActorLine: 5 });
    expect(JSON.stringify(proof)).not.toContain(user);
  });

  it("rejects changed detector inputs, substituted tool text and ambiguous actors", () => {
    expect(() => verify(system, { "prompt.txt": system })).toThrow("differ");
    expect(() => verify(system, { "prompt-template.txt": "other template" })).toThrow("differ");
    expect(() => verify(system, { "prompt-import-tree.json": "[]" })).toThrow("differ");
    expect(() => verify(system.replace(cli, "other tools"))).toThrow("ambiguous");
    expect(() => verify(system.replace("reviewer", "other"))).toThrow("ambiguous");
    expect(() => verify(system.replace("reviewer", "reviewer\n- **actor**: other"))).toThrow("ambiguous");
  });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("trusted agent instruction restoration", () => {
  let repository: string;

  beforeEach(() => {
    repository = fs.mkdtempSync(
      path.join(os.tmpdir(), "trusted-agent-instructions-"),
    );
    git(repository, "init", "-b", "main");
    git(repository, "config", "user.name", "Agent Test");
    git(repository, "config", "user.email", "agent@example.com");
    fs.mkdirSync(path.join(repository, "src/agent"), { recursive: true });
    fs.writeFileSync(
      path.join(repository, "src/agent/AGENTS.md"),
      "trusted instructions\n",
    );
    fs.writeFileSync(path.join(repository, "README.md"), "trusted readme\n");
    git(repository, "add", ".");
    git(repository, "commit", "-m", "trusted base");
  });

  afterEach(() => {
    fs.rmSync(repository, { recursive: true, force: true });
  });

  it("restores trusted files and removes pull-request-added instructions", () => {
    const trustedSha = git(repository, "rev-parse", "HEAD");
    fs.writeFileSync(
      path.join(repository, "src/agent/AGENTS.md"),
      "malicious instructions\n",
    );
    fs.mkdirSync(path.join(repository, "src/new"), { recursive: true });
    fs.writeFileSync(
      path.join(repository, "src/new/AGENTS.md"),
      "new malicious instructions\n",
    );
    fs.writeFileSync(path.join(repository, "README.md"), "pull request readme\n");
    git(repository, "add", ".");
    git(repository, "commit", "-m", "untrusted changes");

    execFileSync("node", [script], {
      cwd: repository,
      env: {
        ...process.env,
        TRUSTED_WORKFLOW_SHA: trustedSha,
      },
    });

    expect(
      fs.readFileSync(
        path.join(repository, "src/agent/AGENTS.md"),
        "utf8",
      ),
    ).toBe("trusted instructions\n");
    expect(fs.existsSync(path.join(repository, "src/new/AGENTS.md"))).toBe(false);
    expect(
      fs.readFileSync(path.join(repository, "README.md"), "utf8"),
    ).toBe("pull request readme\n");
  });
});
