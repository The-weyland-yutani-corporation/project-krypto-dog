"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");

function readNullSeparatedGitOutput(args) {
  const output = execFileSync("git", args);
  return output
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
}

function isAgentInstructionPath(filePath) {
  return path.posix.basename(filePath) === "AGENTS.md";
}

// Check the actual rendered fields before the model runs. Never rewrite the
// prompt, template or detector inputs, and do not log their contents.
function verifyReviewContext(systemPrompt, env) {
  const blocks = [...systemPrompt.matchAll(/<github-context>([\s\S]*?)<\/github-context>/g)];
  const fields = blocks[0]?.[1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean) || [];
  const expected = new Set([
    `- **actor**: ${env.GITHUB_ACTOR}`,
    `- **repository**: ${env.GITHUB_REPOSITORY}`,
    `- **workflow-run-id**: ${env.GITHUB_RUN_ID}`,
  ]);
  if (env.GITHUB_EVENT_NAME === "pull_request" || fields.some((line) => line.startsWith("- **pull-request-number**:"))) {
    expected.add(`- **pull-request-number**: #${env.REVIEW_CONTEXT_PR}`);
  }
  const workspace = fields.filter((line) => /^- \*\*workspace\*\*: \/\S+$/.test(line));
  if (blocks.length !== 1 || !/^[\w.-]+(?:\[bot\])?$/.test(env.GITHUB_ACTOR || "") ||
      !/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY || "") ||
      !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID || "") || !/^[1-9]\d*$/.test(env.REVIEW_CONTEXT_PR || "") ||
      workspace.length > 1 || fields.length !== expected.size + workspace.length ||
      ![...expected].every((field) => fields.includes(field))) {
    throw new Error("Review activation metadata does not match the native GitHub context.");
  }
}

function gitObjectExists(objectName) {
  const result = spawnSync("git", ["cat-file", "-e", objectName], {
    encoding: "utf8",
  });
  if (result.status === 0) {
    return true;
  }
  if (result.status === 128) {
    return false;
  }
  throw new Error(
    `git cat-file failed for ${objectName}: ${result.stderr || result.error || "unknown error"}`,
  );
}

function restoreTrustedAgentInstructions({
  trustedSha = process.env.TRUSTED_WORKFLOW_SHA,
} = {}) {
  if (!trustedSha) {
    throw new Error("TRUSTED_WORKFLOW_SHA is required");
  }

  execFileSync("git", ["cat-file", "-e", `${trustedSha}^{commit}`]);
  const currentPaths = readNullSeparatedGitOutput(["ls-files", "-z"]);
  const trustedPaths = readNullSeparatedGitOutput([
    "ls-tree",
    "-rz",
    "--name-only",
    trustedSha,
  ]);
  const instructionPaths = new Set(
    [...currentPaths, ...trustedPaths].filter(isAgentInstructionPath),
  );

  for (const filePath of instructionPaths) {
    if (gitObjectExists(`${trustedSha}:${filePath}`)) {
      const content = execFileSync("git", ["show", `${trustedSha}:${filePath}`]);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
    } else {
      fs.rmSync(filePath, { force: true });
    }
  }

  process.stdout.write(
    `Restored ${instructionPaths.size} trusted AGENTS.md file(s).\n`,
  );
}

if (require.main === module) {
  if (process.env.REVIEW_CONTEXT_PR !== undefined) {
    verifyReviewContext(fs.readFileSync("/tmp/gh-aw/aw-prompts/system.txt", "utf8"), process.env);
  }
  restoreTrustedAgentInstructions();
}

module.exports = {
  isAgentInstructionPath,
  restoreTrustedAgentInstructions,
  verifyReviewContext,
};
