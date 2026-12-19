"use strict";

const { inflateRawSync } = require("node:zlib");
const { createHash } = require("node:crypto");

// Read one explicitly named, bounded file without extracting archive paths.
function readSingleFileArchive(data, name, maxSize = 65536) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) ||
      !Number.isSafeInteger(maxSize) || maxSize < 1 || maxSize > 524288) {
    throw new Error("Invalid receipt archive constraints.");
  }
  const zip = Buffer.from(data);
  if (zip.length < 22 || zip.length > 262144) throw new Error("Invalid receipt archive size.");
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > zip.length ||
      end + 22 + zip.readUInt16LE(end + 20) !== zip.length ||
      zip.readUInt16LE(end + 4) !== 0 || zip.readUInt16LE(end + 6) !== 0 ||
      zip.readUInt16LE(end + 8) !== 1 || zip.readUInt16LE(end + 10) !== 1) {
    throw new Error("Receipt archive must contain exactly one entry.");
  }
  const directorySize = zip.readUInt32LE(end + 12);
  const directory = zip.readUInt32LE(end + 16);
  if (directory + directorySize !== end || directory + 46 > end ||
      zip.readUInt32LE(directory) !== 0x02014b50) throw new Error("Invalid receipt directory.");
  const flags = zip.readUInt16LE(directory + 8);
  const method = zip.readUInt16LE(directory + 10);
  const compressedSize = zip.readUInt32LE(directory + 20);
  const size = zip.readUInt32LE(directory + 24);
  const nameLength = zip.readUInt16LE(directory + 28);
  const extraLength = zip.readUInt16LE(directory + 30);
  const commentLength = zip.readUInt16LE(directory + 32);
  const local = zip.readUInt32LE(directory + 42);
  if ((flags & ~0x0808) !== 0 || ![0, 8].includes(method) || size > maxSize ||
      directory + 46 + nameLength + extraLength + commentLength !== end ||
      zip.subarray(directory + 46, directory + 46 + nameLength).toString("utf8") !== name ||
      local + 30 > directory || zip.readUInt32LE(local) !== 0x04034b50) {
    throw new Error("Unsupported receipt archive entry.");
  }
  const localNameLength = zip.readUInt16LE(local + 26);
  const start = local + 30 + localNameLength + zip.readUInt16LE(local + 28);
  if (start + compressedSize > directory ||
      zip.readUInt16LE(local + 6) !== flags || zip.readUInt16LE(local + 8) !== method ||
      zip.subarray(local + 30, local + 30 + localNameLength).toString("utf8") !== name) {
    throw new Error("Invalid receipt payload.");
  }
  const compressed = zip.subarray(start, start + compressedSize);
  const content = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: maxSize });
  if (content.length !== size) throw new Error("Receipt length mismatch.");
  return content.toString("utf8");
}

function readReceiptArchive(data) {
  return JSON.parse(readSingleFileArchive(data, "receipt.json"));
}

async function loadRunArchive({ github, owner, repo, run, name }) {
  const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
    owner, repo, run_id: run.id, per_page: 100,
  });
  const matching = artifacts.filter((artifact) =>
    artifact.name === name && !artifact.expired);
  if (matching.length !== 1) throw new Error("A unique trusted-run verdict receipt is required.");
  const download = await github.rest.actions.downloadArtifact({
    owner, repo, artifact_id: matching[0].id, archive_format: "zip",
  });
  return readReceiptArchive(download.data);
}

async function loadRunReceipt({ github, owner, repo, run, headSha }) {
  const receipt = await loadRunArchive({
    github, owner, repo, run, name: `factory-receipt-${headSha}-${run.run_attempt}`,
  });
  if (receipt.schemaVersion !== 1 || receipt.runId !== run.id ||
      receipt.runAttempt !== run.run_attempt || receipt.headSha !== headSha ||
      !Array.isArray(receipt.checks)) throw new Error("Verdict receipt does not match its trusted run.");
  return receipt;
}

function isSafeArchiveEntryPath(entryPath) {
  if (typeof entryPath !== "string" || entryPath.length === 0 || entryPath.length > 256 ||
      entryPath.startsWith("/") || entryPath.includes("\\") || entryPath.includes("\0")) {
    return false;
  }
  return entryPath.split("/").every((segment) =>
    segment.length > 0 && segment !== "." && segment !== ".." && /^[a-zA-Z0-9._-]+$/.test(segment),
  );
}

// Read an allowlisted set of bounded files from a multi-entry zip archive without
// extracting paths to disk. Validates every entry header in the archive.
function readArchiveFiles(data, allowedPaths, options = {}) {
  const allow = allowedPaths instanceof Set ? allowedPaths : new Set(allowedPaths);
  const maxArchiveSize = options.maxArchiveSize ?? 2097152;
  const maxEntries = options.maxEntries ?? 64;
  const maxFileSize = options.maxFileSize ?? 524288;
  const maxTotalSize = options.maxTotalSize ?? 2097152;
  if (allow.size === 0 || [...allow].some((item) => !isSafeArchiveEntryPath(item)) ||
      !Number.isSafeInteger(maxArchiveSize) || maxArchiveSize < 22 || maxArchiveSize > 2097152 ||
      !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 128 ||
      !Number.isSafeInteger(maxFileSize) || maxFileSize < 1 || maxFileSize > 524288 ||
      !Number.isSafeInteger(maxTotalSize) || maxTotalSize < maxFileSize || maxTotalSize > 2097152) {
    throw new Error("Invalid archive constraints.");
  }
  const zip = Buffer.from(data);
  if (zip.length < 22 || zip.length > maxArchiveSize) throw new Error("Invalid archive size.");
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > zip.length ||
      end + 22 + zip.readUInt16LE(end + 20) !== zip.length ||
      zip.readUInt16LE(end + 4) !== 0 || zip.readUInt16LE(end + 6) !== 0) {
    throw new Error("Invalid archive directory footer.");
  }
  const entryCount = zip.readUInt16LE(end + 8);
  if (entryCount !== zip.readUInt16LE(end + 10) || entryCount < 1 || entryCount > maxEntries) {
    throw new Error("Archive entry count is empty or exceeds bound.");
  }
  const directorySize = zip.readUInt32LE(end + 12);
  const directory = zip.readUInt32LE(end + 16);
  if (directory + directorySize !== end || directory > end) {
    throw new Error("Invalid archive directory.");
  }
  const seen = new Set();
  const files = new Map();
  let cursor = directory;
  let totalInflated = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > end || zip.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid archive directory entry.");
    }
    const flags = zip.readUInt16LE(cursor + 8);
    const method = zip.readUInt16LE(cursor + 10);
    const compressedSize = zip.readUInt32LE(cursor + 20);
    const size = zip.readUInt32LE(cursor + 24);
    const nameLength = zip.readUInt16LE(cursor + 28);
    const extraLength = zip.readUInt16LE(cursor + 30);
    const commentLength = zip.readUInt16LE(cursor + 32);
    const local = zip.readUInt32LE(cursor + 42);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > end || (flags & ~0x0808) !== 0 || ![0, 8].includes(method)) {
      throw new Error("Unsupported archive entry.");
    }
    const entryName = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    const isDirectory = entryName.endsWith("/") && size === 0 && compressedSize === 0;
    const normalized = isDirectory ? entryName.slice(0, -1) : entryName;
    if (!isSafeArchiveEntryPath(normalized) || seen.has(entryName)) {
      throw new Error("Unsafe or duplicate archive entry path.");
    }
    seen.add(entryName);
    if (local + 30 > directory || zip.readUInt32LE(local) !== 0x04034b50) {
      throw new Error("Invalid archive local header.");
    }
    const localNameLength = zip.readUInt16LE(local + 26);
    const start = local + 30 + localNameLength + zip.readUInt16LE(local + 28);
    if (start + compressedSize > directory ||
        zip.readUInt16LE(local + 6) !== flags || zip.readUInt16LE(local + 8) !== method ||
        zip.subarray(local + 30, local + 30 + localNameLength).toString("utf8") !== entryName) {
      throw new Error("Invalid archive entry payload.");
    }
    if (!isDirectory && allow.has(entryName)) {
      if (size > maxFileSize || totalInflated + size > maxTotalSize) {
        throw new Error("Archive entry exceeds size bound.");
      }
      const compressed = zip.subarray(start, start + compressedSize);
      const content = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: maxFileSize });
      if (content.length !== size) throw new Error("Archive entry length mismatch.");
      totalInflated += content.length;
      files.set(entryName, content.toString("utf8"));
    }
    cursor = next;
  }
  if (cursor !== end) throw new Error("Invalid archive directory boundary.");
  return files;
}

async function loadSafeOutputOutcomes({ github, owner, repo, run }) {
  const { data } = await github.rest.actions.listWorkflowRunArtifacts({ owner, repo, run_id: run.id, per_page: 100 });
  if (!Array.isArray(data.artifacts) || data.artifacts.length !== data.total_count || data.total_count > 100) {
    throw new Error("Incomplete safe-output inventory.");
  }
  const matches = data.artifacts.filter((item) => item.name === "safe-outputs-items");
  const [artifact] = matches;
  if (matches.length !== 1 || run.run_attempt !== 1 || artifact.expired !== false ||
      !Number.isSafeInteger(artifact.id) || artifact.id <= 0 || !Number.isSafeInteger(artifact.size_in_bytes) ||
      artifact.size_in_bytes < 1 || artifact.size_in_bytes > 262144 ||
      artifact.workflow_run?.id !== run.id || artifact.workflow_run.repository_id !== run.repository.id ||
      artifact.workflow_run.head_repository_id !== run.repository.id || artifact.workflow_run.head_sha !== run.head_sha) {
    throw new Error("A unique bounded safe-output archive from this run is required.");
  }
  let bytes;
  try {
    const response = await github.rest.actions.downloadArtifact({ owner, repo, artifact_id: artifact.id, archive_format: "zip" });
    bytes = Buffer.from(response.data);
  } catch {
    // Artifact URLs contain signed query strings.
    throw new Error("Safe-output archive download failed.");
  }
  if (bytes.length !== artifact.size_in_bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== artifact.digest) {
    throw new Error("Safe-output archive integrity check failed.");
  }
  const name = "safe-output-outcomes.jsonl";
  const text = readArchiveFiles(bytes, [name], { maxFileSize: 65536 }).get(name);
  if (!text?.trim()) throw new Error("Safe-output outcome evidence missing.");
  return text.trim().split(/\r?\n/).map((line) => JSON.parse(line));
}

module.exports = { readSingleFileArchive, readArchiveFiles, readReceiptArchive, loadRunArchive, loadRunReceipt, loadSafeOutputOutcomes };
