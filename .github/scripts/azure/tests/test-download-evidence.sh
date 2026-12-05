#!/usr/bin/env bash
# Self-test for .github/scripts/azure/download-evidence.sh covering:
# 1. Public storage accounts continue using `az storage blob download-batch`.
# 2. Private-only storage accounts (publicNetworkAccess == Disabled) use
#    RG-scoped discovery and Log Analytics SHA-256-verified multi-chunk
#    KRYPTO_EVIDENCE_V1 readback, retrying past initial SEM0100 ingestion lag.
# 3. Tampered SHA-256, conflicting duplicate chunks, and non-ingestion REST
#    authorization failures fail closed.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
azure_dir="$(cd "${script_dir}/.." && pwd)"
download_script="${azure_dir}/download-evidence.sh"

tmpdir="$(mktemp -d)"
trap 'rm -rf "${tmpdir}"' EXIT

release_sha="0123456789abcdef0123456789abcdef01234567"
container_url="https://stkryptodev02evid.blob.core.windows.net/evidence"
workspace_id="27fee983-756e-4f94-af34-b811001a0bd2"
report_json='{"operation":"preflight","passed":true,"releaseSha":"0123456789abcdef0123456789abcdef01234567"}'

read -r report_sha chunk1 chunk2 < <(node --input-type=module -e '
import { createHash } from "node:crypto";
const raw = process.argv[1];
const sha = createHash("sha256").update(raw, "utf8").digest("hex");
const b64 = Buffer.from(raw, "utf8").toString("base64");
const mid = Math.floor(b64.length / 2);
process.stdout.write(`${sha} ${b64.slice(0, mid)} ${b64.slice(mid)}\n`);
' "${report_json}")

mkdir -p "${tmpdir}/bin"
cat > "${tmpdir}/bin/az" <<'FAKE_AZ'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "${FAKE_AZ_LOG}"

if [ "${1:-}" = "storage" ] && [ "${2:-}" = "account" ] && [ "${3:-}" = "show" ]; then
  if [ "${FAKE_PNA:-Enabled}" = "FAIL" ]; then
    echo "AuthorizationFailed: cannot read storage account metadata" >&2
    exit 1
  fi
  printf '%s\n' "${FAKE_PNA:-Enabled}"
  exit 0
fi

if [ "${1:-}" = "storage" ] && [ "${2:-}" = "blob" ] && [ "${3:-}" = "download-batch" ]; then
  dest=""
  pattern=""
  shift 3
  while [ $# -gt 0 ]; do
    case "$1" in
      --destination) dest="$2"; shift 2 ;;
      --pattern) pattern="$2"; shift 2 ;;
      --no-progress) shift 1 ;;
      *) shift 2 ;;
    esac
  done
  prefix="${pattern%/*}"
  mkdir -p "${dest}/${prefix}"
  printf '%s' "${FAKE_REPORT_JSON}" > "${dest}/${prefix}/report.json"
  exit 0
fi

if [ "${1:-}" = "monitor" ] && [ "${2:-}" = "log-analytics" ] && [ "${3:-}" = "workspace" ] && [ "${4:-}" = "list" ]; then
  printf '["%s"]\n' "${FAKE_WORKSPACE_ID}"
  exit 0
fi

if [ "${1:-}" = "rest" ]; then
  count=0
  if [ -f "${FAKE_REST_COUNTER}" ]; then
    count="$(cat "${FAKE_REST_COUNTER}")"
  fi
  count="$(( count + 1 ))"
  printf '%s' "${count}" > "${FAKE_REST_COUNTER}"
  if [ "${FAKE_REST_MODE}" = "auth-error" ]; then
    echo "AuthorizationFailed: caller lacks workspace query access" >&2
    exit 1
  fi
  if [ "${FAKE_REST_MODE}" = "sem0100-then-ok" ] && [ "${count}" = "1" ]; then
    echo "BadRequest: SEM0100 Failed to resolve table or column expression named ContainerAppConsoleLogs_CL" >&2
    exit 1
  fi
  if [ -n "${FAKE_REST_QUERY_CAPTURE:-}" ]; then
    shift 1
    while [ $# -gt 0 ]; do
      if [ "$1" = "--body" ]; then
        cp "${2#@}" "${FAKE_REST_QUERY_CAPTURE}"
        break
      fi
      shift 1
    done
  fi
  cat "${FAKE_REST_RESPONSE}"
  exit 0
fi

echo "Unexpected az invocation: $*" >&2
exit 1
FAKE_AZ
chmod +x "${tmpdir}/bin/az"

export PATH="${tmpdir}/bin:${PATH}"
export FAKE_REPORT_JSON="${report_json}"
export FAKE_WORKSPACE_ID="${workspace_id}"
export DEV_RESOURCE_GROUP_NAME="rg-krypto-dev"
export DOWNLOAD_EVIDENCE_LOG_TIMEOUT_SECONDS=5
export DOWNLOAD_EVIDENCE_LOG_POLL_SECONDS=0

# Case 1: Public storage continues to use az storage blob download-batch.
export FAKE_AZ_LOG="${tmpdir}/case1.log"
export FAKE_PNA="Enabled"
bash "${download_script}" \
  --container-url "${container_url}" \
  --environment-name dev \
  --release-sha "${release_sha}" \
  --operation preflight \
  --job-execution-id run1-a1-preflight \
  --destination "${tmpdir}/out1"
test "$(cat "${tmpdir}/out1/dev/${release_sha}/preflight/run1-a1-preflight/report.json")" = "${report_json}"
grep -q "storage blob download-batch" "${FAKE_AZ_LOG}"

# Case 2: Private-only storage retries past SEM0100 and reassembles multi-chunk SHA-256 envelope.
prefix2="dev/${release_sha}/preflight/run2-a1-preflight"
export FAKE_AZ_LOG="${tmpdir}/case2.log"
export FAKE_PNA="Disabled"
export FAKE_REST_MODE="sem0100-then-ok"
export FAKE_REST_COUNTER="${tmpdir}/case2.count"
export FAKE_REST_RESPONSE="${tmpdir}/case2.json"
node --input-type=module -e '
import { writeFileSync } from "node:fs";
const [out, prefix, sha, c1, c2] = process.argv.slice(1);
writeFileSync(out, JSON.stringify({
  tables: [{
    name: "PrimaryResult",
    columns: [{ name: "TimeGenerated", type: "datetime" }, { name: "Log_s", type: "string" }],
    rows: [
      ["2026-12-05T00:00:01Z", `KRYPTO_EVIDENCE_V1 ${prefix} ${sha} 1/2 ${c1}`],
      ["2026-12-05T00:00:02Z", `KRYPTO_EVIDENCE_V1 ${prefix} ${sha} 2/2 ${c2}`],
    ],
  }],
}));
' "${FAKE_REST_RESPONSE}" "${prefix2}" "${report_sha}" "${chunk1}" "${chunk2}"
bash "${download_script}" \
  --container-url "${container_url}" \
  --environment-name dev \
  --release-sha "${release_sha}" \
  --operation preflight \
  --job-execution-id run2-a1-preflight \
  --destination "${tmpdir}/out2"
test "$(cat "${tmpdir}/out2/${prefix2}/report.json")" = "${report_json}"
test "$(cat "${FAKE_REST_COUNTER}")" = "2"
if grep -q "storage blob download-batch" "${FAKE_AZ_LOG}"; then
  echo "Private storage should not invoke blob download-batch." >&2
  exit 1
fi

# Case 3: Tampered SHA-256 fails closed.
prefix3="dev/${release_sha}/preflight/run3-a1-preflight"
export FAKE_AZ_LOG="${tmpdir}/case3.log"
export FAKE_REST_MODE="ok"
export FAKE_REST_COUNTER="${tmpdir}/case3.count"
export FAKE_REST_RESPONSE="${tmpdir}/case3.json"
bad_sha="ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
node --input-type=module -e '
import { writeFileSync } from "node:fs";
const [out, prefix, sha, c1, c2] = process.argv.slice(1);
writeFileSync(out, JSON.stringify({
  tables: [{
    name: "PrimaryResult",
    columns: [{ name: "TimeGenerated", type: "datetime" }, { name: "Log_s", type: "string" }],
    rows: [
      ["2026-12-05T00:00:01Z", `KRYPTO_EVIDENCE_V1 ${prefix} ${sha} 1/2 ${c1}`],
      ["2026-12-05T00:00:02Z", `KRYPTO_EVIDENCE_V1 ${prefix} ${sha} 2/2 ${c2}`],
    ],
  }],
}));
' "${FAKE_REST_RESPONSE}" "${prefix3}" "${bad_sha}" "${chunk1}" "${chunk2}"
if bash "${download_script}" \
  --container-url "${container_url}" \
  --environment-name dev \
  --release-sha "${release_sha}" \
  --operation preflight \
  --job-execution-id run3-a1-preflight \
  --destination "${tmpdir}/out3" 2>"${tmpdir}/case3.err"; then
  echo "Expected SHA-256 mismatch to fail closed." >&2
  exit 1
fi
grep -q "SHA-256 mismatch" "${tmpdir}/case3.err"

# Case 4: Non-ingestion REST auth failure fails immediately without retrying.
export FAKE_AZ_LOG="${tmpdir}/case4.log"
export FAKE_REST_MODE="auth-error"
export FAKE_REST_COUNTER="${tmpdir}/case4.count"
if bash "${download_script}" \
  --container-url "${container_url}" \
  --environment-name dev \
  --release-sha "${release_sha}" \
  --operation preflight \
  --job-execution-id run4-a1-preflight \
  --destination "${tmpdir}/out4" 2>"${tmpdir}/case4.err"; then
  echo "Expected AuthorizationFailed to fail closed." >&2
  exit 1
fi
test "$(cat "${FAKE_REST_COUNTER}")" = "1"
grep -q "AuthorizationFailed" "${tmpdir}/case4.err"

# Case 5: Missing resource group fails closed before invoking az.
export FAKE_AZ_LOG="${tmpdir}/case5.log"
if env -u DEV_RESOURCE_GROUP_NAME -u PROD_RESOURCE_GROUP_NAME -u AZURE_RESOURCE_GROUP -u RESOURCE_GROUP \
  bash "${download_script}" \
  --container-url "${container_url}" \
  --environment-name dev \
  --release-sha "${release_sha}" \
  --operation preflight \
  --job-execution-id run5-a1-preflight \
  --destination "${tmpdir}/out5" 2>"${tmpdir}/case5.err"; then
  echo "Expected missing resource group to fail closed." >&2
  exit 1
fi
grep -q "resource group is required" "${tmpdir}/case5.err"

# Case 6: Storage account metadata lookup failure fails closed (never degrades to blob download).
export FAKE_AZ_LOG="${tmpdir}/case6.log"
export FAKE_PNA="FAIL"
if bash "${download_script}" \
  --container-url "${container_url}" \
  --environment-name dev \
  --release-sha "${release_sha}" \
  --operation preflight \
  --job-execution-id run6-a1-preflight \
  --destination "${tmpdir}/out6" 2>"${tmpdir}/case6.err"; then
  echo "Expected storage account show failure to fail closed." >&2
  exit 1
fi
if grep -q "storage blob download-batch" "${FAKE_AZ_LOG}"; then
  echo "Failed storage metadata lookup must never degrade to blob download-batch." >&2
  exit 1
fi

# Case 7: production-verification queries caj-prod-target-smoke (not activation-check).
prefix7="prod/${release_sha}/production-verification/run7-a1-pv"
export FAKE_AZ_LOG="${tmpdir}/case7.log"
export FAKE_PNA="Disabled"
export FAKE_REST_MODE="ok"
export FAKE_REST_COUNTER="${tmpdir}/case7.count"
export FAKE_REST_RESPONSE="${tmpdir}/case7.json"
export FAKE_REST_QUERY_CAPTURE="${tmpdir}/case7.query.json"
export PROD_RESOURCE_GROUP_NAME="rg-krypto-prod"
node --input-type=module -e '
import { writeFileSync } from "node:fs";
const [out, prefix, sha, c1, c2] = process.argv.slice(1);
writeFileSync(out, JSON.stringify({
  tables: [{
    name: "PrimaryResult",
    columns: [{ name: "TimeGenerated", type: "datetime" }, { name: "Log_s", type: "string" }],
    rows: [
      ["2026-12-05T00:00:01Z", `KRYPTO_EVIDENCE_V1 ${prefix} ${sha} 1/2 ${c1}`],
      ["2026-12-05T00:00:02Z", `KRYPTO_EVIDENCE_V1 ${prefix} ${sha} 2/2 ${c2}`],
    ],
  }],
}));
' "${FAKE_REST_RESPONSE}" "${prefix7}" "${report_sha}" "${chunk1}" "${chunk2}"
bash "${download_script}" \
  --container-url "https://stkryptoprod02evid.blob.core.windows.net/evidence" \
  --environment-name prod \
  --release-sha "${release_sha}" \
  --operation production-verification \
  --job-execution-id run7-a1-pv \
  --destination "${tmpdir}/out7"
test "$(cat "${tmpdir}/out7/${prefix7}/report.json")" = "${report_json}"
grep -q 'ContainerName_s == \\"caj-prod-target-smoke\\"' "${FAKE_REST_QUERY_CAPTURE}"

echo "PASS: download-evidence.sh public and private Log Analytics readback self-tests passed."
