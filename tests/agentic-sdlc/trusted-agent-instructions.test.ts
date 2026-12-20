import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
