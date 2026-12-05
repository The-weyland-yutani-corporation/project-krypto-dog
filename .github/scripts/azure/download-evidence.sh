#!/usr/bin/env bash
# Downloads exactly one immutable evidence prefix
# (ENVIRONMENT_NAME/RELEASE_SHA/OPERATION/JOB_EXECUTION_ID) from the
# evidence Blob container, authenticating with the workflow's own OIDC
# federated identity (`az login` must already have run in the calling
# job; this script never accepts or uses a storage account key or SAS
# token -- `--auth-mode login` only, relying on the identity's
# `Storage Blob Data Reader` container-scoped role, per
# infra/README.md "Least-privilege identity design").
#
# Usage:
#   download-evidence.sh \
#     --container-url <bare-https-evidence-container-url> \
#     --environment-name <name> \
#     --release-sha <40-hex> \
#     --operation <allowlisted-operation> \
#     --job-execution-id <validated-id> \
#     --destination <local-directory>
#
# Fails closed: rejects a container URL carrying a credential, SAS query
# string, or fragment (mirrors scripts/azure/lib/evidence-upload.ts's
# validateContainerUrl), rejects any path-traversal attempt in the
# derived prefix, and fails if no report.json is found under the
# destination after downloading -- a silent empty download is never
# treated as success.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "${script_dir}/lib/common.sh"

container_url=""
environment_name=""
release_sha=""
operation=""
job_execution_id=""
destination=""
resource_group="${AZURE_RESOURCE_GROUP:-${RESOURCE_GROUP:-}}"

while [ $# -gt 0 ]; do
  case "$1" in
    --container-url)
      container_url="${2:?--container-url requires a value}"
      shift 2
      ;;
    --environment-name)
      environment_name="${2:?--environment-name requires a value}"
      shift 2
      ;;
    --release-sha)
      release_sha="${2:?--release-sha requires a value}"
      shift 2
      ;;
    --operation)
      operation="${2:?--operation requires a value}"
      shift 2
      ;;
    --job-execution-id)
      job_execution_id="${2:?--job-execution-id requires a value}"
      shift 2
      ;;
    --destination)
      destination="${2:?--destination requires a value}"
      shift 2
      ;;
    --resource-group)
      resource_group="${2:?--resource-group requires a value}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

environment_name="$(azure_validate_environment_name "${environment_name}")"
release_sha="$(azure_validate_release_sha "${release_sha}")"
operation="$(azure_validate_operation "${operation}")"
job_execution_id="$(azure_validate_job_execution_id "${job_execution_id}")"
if [ -z "${resource_group}" ]; then
  case "${environment_name}" in
    dev) resource_group="${DEV_RESOURCE_GROUP_NAME:-}" ;;
    prod) resource_group="${PROD_RESOURCE_GROUP_NAME:-}" ;;
  esac
fi
if [ -z "${resource_group}" ]; then
  echo "Evidence storage resource group is required (pass --resource-group or set AZURE_RESOURCE_GROUP / DEV_RESOURCE_GROUP_NAME / PROD_RESOURCE_GROUP_NAME)." >&2
  exit 1
fi
resource_group="$(azure_validate_resource_group "${resource_group}")"

if [ -z "${container_url}" ]; then
  echo "--container-url is required." >&2
  exit 1
fi
if [ -z "${destination}" ]; then
  echo "--destination is required." >&2
  exit 1
fi

# Bare HTTPS container URL only -- no credential, query string, or
# fragment. Reject with node (URL parsing is far less error-prone than a
# hand-rolled regex for this).
node --input-type=module -e '
const url = new URL(process.argv[1]);
if (url.protocol !== "https:") {
  console.error("EVIDENCE_CONTAINER_URL must use HTTPS.");
  process.exit(1);
}
if (url.username || url.password || url.search || url.hash) {
  console.error("EVIDENCE_CONTAINER_URL must be a bare container URL with no credentials, query string, or fragment.");
  process.exit(1);
}
' "${container_url}"

account_name="$(node --input-type=module -e '
const url = new URL(process.argv[1]);
const host = url.host;
const suffix = ".blob.core.windows.net";
if (!host.endsWith(suffix)) {
  console.error(`Unexpected evidence container host: ${host}`);
  process.exit(1);
}
process.stdout.write(host.slice(0, -suffix.length));
' "${container_url}")"

container_name="$(node --input-type=module -e '
const url = new URL(process.argv[1]);
const segments = url.pathname.split("/").filter(Boolean);
if (segments.length !== 1) {
  console.error(`Expected exactly one path segment (the container name) in ${url.pathname}`);
  process.exit(1);
}
process.stdout.write(segments[0]);
' "${container_url}")"

prefix="${environment_name}/${release_sha}/${operation}/${job_execution_id}"
case "${prefix}" in
  *..*)
    echo "Derived evidence prefix contains a path traversal segment: ${prefix}" >&2
    exit 1
    ;;
esac

mkdir -p "${destination}"

expected_ops_container_name() {
  case "$1" in
    migrate-init|database-inspection)
      printf 'caj-%s-migrate-init' "${environment_name}"
      ;;
    preflight)
      printf 'caj-%s-preflight' "${environment_name}"
      ;;
    verified-backup)
      printf 'caj-%s-verified-backup' "${environment_name}"
      ;;
    target-smoke|production-verification)
      printf 'caj-%s-target-smoke' "${environment_name}"
      ;;
    activation-check|deployment-admission)
      printf 'caj-%s-activation-check' "${environment_name}"
      ;;
    *)
      echo "Unsupported operation for ops container lookup: $1" >&2
      return 1
      ;;
  esac
}

# Deterministically inspect whether the evidence storage account enforces
# private-only networking (publicNetworkAccess == Disabled) using the
# explicit RG-scoped lookup (never subscription-wide `az group list` and
# never silently degrading to blob download if the lookup fails).
storage_rg="${resource_group}"
storage_pna="$(az storage account show \
  --name "${account_name}" \
  --resource-group "${storage_rg}" \
  --query 'publicNetworkAccess' \
  --output tsv)"
storage_pna="${storage_pna%$'\r'}"

if [ "${storage_pna}" = "Disabled" ]; then
  echo "Evidence storage '${account_name}' enforces publicNetworkAccess=Disabled; retrieving Ed25519-authenticated post-upload evidence for '${prefix}' from Log Analytics in '${storage_rg}'."
  signing_public_key="${EVIDENCE_SIGNING_PUBLIC_KEY:-}"
  if [ -z "${signing_public_key}" ]; then
    echo "EVIDENCE_SIGNING_PUBLIC_KEY is required to authenticate Log Analytics evidence when publicNetworkAccess=Disabled." >&2
    exit 1
  fi
  node --input-type=module -e '
import { createPublicKey } from "node:crypto";
const raw = (process.env.EVIDENCE_SIGNING_PUBLIC_KEY || "").trim();
try {
  const key = createPublicKey({
    key: Buffer.from(raw, "base64"),
    format: "der",
    type: "spki",
  });
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Expected ed25519 public key.");
  }
} catch {
  console.error("EVIDENCE_SIGNING_PUBLIC_KEY must be a valid base64-encoded Ed25519 SPKI DER public key.");
  process.exit(1);
}
'
  workspaces_json="$(az monitor log-analytics workspace list \
    --resource-group "${storage_rg}" \
    --query '[].customerId' \
    --output json)"
  workspace_id="$(node --input-type=module -e '
const list = JSON.parse(process.argv[1]);
if (!Array.isArray(list) || list.length !== 1 || typeof list[0] !== "string") {
  console.error(`Expected exactly one Log Analytics workspace in resource group; found ${Array.isArray(list) ? list.length : "invalid"}.`);
  process.exit(1);
}
const id = list[0].trim();
if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(id)) {
  console.error(`Invalid Log Analytics workspace customerId: ${id}`);
  process.exit(1);
}
process.stdout.write(id);
' "${workspaces_json}")"

  expected_container="$(expected_ops_container_name "${operation}")"
  timeout_seconds="${DOWNLOAD_EVIDENCE_LOG_TIMEOUT_SECONDS:-360}"
  poll_seconds="${DOWNLOAD_EVIDENCE_LOG_POLL_SECONDS:-15}"
  if ! [[ "${timeout_seconds}" =~ ^[1-9][0-9]*$ ]] || ! [[ "${poll_seconds}" =~ ^[0-9]+$ ]]; then
    echo "Invalid Log Analytics poll timing configuration." >&2
    exit 1
  fi

  query_body_file="$(mktemp)"
  query_response_file="$(mktemp)"
  query_stderr_file="$(mktemp)"
  trap 'rm -f "${query_body_file}" "${query_response_file}" "${query_stderr_file}"' EXIT

  node --input-type=module -e '
import { writeFileSync } from "node:fs";
const [outPath, containerName, prefix] = process.argv.slice(1);
const query = [
  "ContainerAppConsoleLogs_CL",
  `| where ContainerName_s == "${containerName}"`,
  `| where Stream_s == "stdout"`,
  `| where Log_s startswith "KRYPTO_EVIDENCE_V2 ${prefix} "`,
  "| project TimeGenerated, Log_s",
  "| order by TimeGenerated asc",
].join("\n");
writeFileSync(outPath, JSON.stringify({ query, timespan: "PT2H" }), "utf8");
' "${query_body_file}" "${expected_container}" "${prefix}"

  deadline="$(( $(date +%s) + timeout_seconds ))"
  report_output_path="${destination}/${prefix}/report.json"
  mkdir -p "${destination}/${prefix}"
  retrieved=0

  while true; do
    if az rest \
      --method POST \
      --uri "https://api.loganalytics.io/v1/workspaces/${workspace_id}/query" \
      --resource "https://api.loganalytics.io" \
      --body "@${query_body_file}" \
      --output json > "${query_response_file}" 2> "${query_stderr_file}"; then
      parse_status="$(node --input-type=module -e '
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [responsePath, expectedPrefix, outputPath] = process.argv.slice(1);
const publicKey = createPublicKey({
  key: Buffer.from((process.env.EVIDENCE_SIGNING_PUBLIC_KEY || "").trim(), "base64"),
  format: "der",
  type: "spki",
});
const payload = JSON.parse(readFileSync(responsePath, "utf8"));
const table = Array.isArray(payload?.tables) ? payload.tables[0] : null;
if (!table || !Array.isArray(table.columns) || !Array.isArray(table.rows)) {
  console.error("Log Analytics query returned an unexpected payload shape.");
  process.exit(2);
}
const logCol = table.columns.findIndex((c) => c && c.name === "Log_s");
if (logCol < 0) {
  console.error("Log Analytics query result is missing the Log_s column.");
  process.exit(2);
}
const markerPrefix = `KRYPTO_EVIDENCE_V2 ${expectedPrefix} `;
const lineRe = /^KRYPTO_EVIDENCE_V2 (\S+) ([0-9a-f]{64}) ([1-9][0-9]*)\/([1-9][0-9]*) ([A-Za-z0-9+/=]+) ([A-Za-z0-9+/=]+)$/;
let expectedSha = null;
let expectedTotal = null;
const chunks = new Map();

for (const row of table.rows) {
  if (!Array.isArray(row) || typeof row[logCol] !== "string") continue;
  const line = row[logCol].trim();
  if (!line.startsWith(markerPrefix)) continue;
  const match = lineRe.exec(line);
  if (!match || match[1] !== expectedPrefix) {
    // Ignore malformed/unauthenticated rows so forged Log Analytics entries
    // cannot poison or block an authentic ops-job envelope.
    continue;
  }
  const sha = match[2];
  const idx = Number(match[3]);
  const total = Number(match[4]);
  const sigB64 = match[5];
  const data = match[6];
  if (total > 64 || idx < 1 || idx > total) continue;

  const canonical = `KRYPTO_EVIDENCE_V2\n${expectedPrefix}\n${sha}\n${idx}/${total}\n${data}`;
  let authentic = false;
  try {
    authentic = verify(null, Buffer.from(canonical, "utf8"), publicKey, Buffer.from(sigB64, "base64"));
  } catch {
    authentic = false;
  }
  if (!authentic) {
    // Drop rows whose Ed25519 signature fails verification -- an attacker
    // with the workspace shared key can neither forge nor DoS the real job.
    continue;
  }

  if (expectedSha === null) {
    expectedSha = sha;
    expectedTotal = total;
  } else if (expectedSha !== sha || expectedTotal !== total) {
    console.error("Conflicting authenticated KRYPTO_EVIDENCE_V2 sha256 or chunk count for prefix.");
    process.exit(2);
  }
  const existing = chunks.get(idx);
  if (existing !== undefined && existing !== data) {
    console.error(`Conflicting duplicate authenticated KRYPTO_EVIDENCE_V2 chunk ${idx}/${total}.`);
    process.exit(2);
  }
  chunks.set(idx, data);
}

if (expectedSha === null || expectedTotal === null || chunks.size < expectedTotal) {
  process.stdout.write("WAIT");
  process.exit(0);
}

const b64 = Array.from({ length: expectedTotal }, (_, i) => chunks.get(i + 1)).join("");
const decoded = Buffer.from(b64, "base64");
if (decoded.length === 0 || decoded.length > 262144) {
  console.error(`Decoded evidence report size out of bounds: ${decoded.length} bytes.`);
  process.exit(2);
}
const actualSha = createHash("sha256").update(decoded).digest("hex");
if (actualSha !== expectedSha) {
  console.error(`Evidence SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}.`);
  process.exit(2);
}
const parsed = JSON.parse(decoded.toString("utf8"));
if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
  console.error("Decoded evidence report must be a JSON object.");
  process.exit(2);
}
writeFileSync(outputPath, decoded, { flag: "wx" });
process.stdout.write("OK");
' "${query_response_file}" "${prefix}" "${report_output_path}")"
      if [ "${parse_status}" = "OK" ]; then
        retrieved=1
        break
      fi
    else
      if ! grep -Eiq 'SEM0100|SemanticError|ContainerAppConsoleLogs_CL' "${query_stderr_file}"; then
        cat "${query_stderr_file}" >&2
        exit 1
      fi
    fi

    if [ "$(date +%s)" -ge "${deadline}" ]; then
      echo "Timed out after ${timeout_seconds}s waiting for authenticated KRYPTO_EVIDENCE_V2 log record for '${prefix}'." >&2
      if [ -s "${query_stderr_file}" ]; then
        cat "${query_stderr_file}" >&2
      fi
      exit 1
    fi
    if [ "${poll_seconds}" -gt 0 ]; then
      sleep "${poll_seconds}"
    fi
  done

  if [ "${retrieved}" != "1" ]; then
    echo "Failed to retrieve verified evidence report for '${prefix}'." >&2
    exit 1
  fi
elif [ "${storage_pna}" = "Enabled" ]; then
  echo "Downloading evidence prefix '${prefix}' from container '${container_name}' (account '${account_name}') to '${destination}'."

  az storage blob download-batch \
    --account-name "${account_name}" \
    --auth-mode login \
    --source "${container_name}" \
    --destination "${destination}" \
    --pattern "${prefix}/*" \
    --no-progress \
    --overwrite false
else
  echo "Unexpected publicNetworkAccess value '${storage_pna}' for storage account '${account_name}' in resource group '${storage_rg}'." >&2
  exit 1
fi

report_count="$(find "${destination}/${prefix}" -type f -name 'report.json' 2>/dev/null | wc -l | tr -d ' ')"
if [ "${report_count}" = "0" ]; then
  echo "No report.json found under ${destination}/${prefix} after download -- treating as a failed evidence download." >&2
  exit 1
fi

echo "Downloaded evidence prefix '${prefix}' (${report_count} report.json file(s) found)."
echo "evidence_path=${destination}/${prefix}"
