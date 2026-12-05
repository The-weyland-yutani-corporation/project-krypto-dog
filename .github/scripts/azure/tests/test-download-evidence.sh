#!/usr/bin/env bash
# Self-test for .github/scripts/azure/download-evidence.sh covering:
# 1. Public storage accounts continue using `az storage blob download-batch`.
# 2. Private-only storage accounts (publicNetworkAccess == Disabled) use
#    RG-scoped discovery and Log Analytics Ed25519-authenticated multi-chunk
#    KRYPTO_EVIDENCE_V2 readback, retrying past SEM0100 and ignoring forged
#    unauthenticated rows (preventing both forgery and DoS).
# 3. Missing public key, forged-only rows, missing resource group, storage
#    metadata lookup failure, and non-ingestion REST auth errors fail closed.
# 4. production-verification queries caj-<env>-target-smoke.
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

read -r signing_priv_b64 signing_pub_b64 wrong_priv_b64 report_sha chunk1 chunk2 < <(node --input-type=module -e '
import { createHash, generateKeyPairSync } from "node:crypto";
const raw = process.argv[1];
const kp = generateKeyPairSync("ed25519");
const wrong = generateKeyPairSync("ed25519");
const priv = kp.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
const pub = kp.publicKey.export({ type: "spki", format: "der" }).toString("base64");
const wrongPriv = wrong.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
const sha = createHash("sha256").update(raw, "utf8").digest("hex");
const b64 = Buffer.from(raw, "utf8").toString("base64");
const mid = Math.floor(b64.length / 2);
process.stdout.write(`${priv} ${pub} ${wrongPriv} ${sha} ${b64.slice(0, mid)} ${b64.slice(mid)}\n`);
' "${report_json}")

write_signed_response() {
  local out_file="$1" prefix="$2" priv_b64="$3" sha="$4" c1="$5" c2="$6" include_forged="${7:-0}"
  node --input-type=module -e '
import { createPrivateKey, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
const [out, prefix, privB64, sha, c1, c2, includeForged] = process.argv.slice(1);
const key = createPrivateKey({ key: Buffer.from(privB64, "base64"), format: "der", type: "pkcs8" });
const mk = (ord, chunk) => {
  const canonical = `KRYPTO_EVIDENCE_V2\n${prefix}\n${sha}\n${ord}\n${chunk}`;
  const sig = sign(null, Buffer.from(canonical, "utf8"), key).toString("base64");
  return `KRYPTO_EVIDENCE_V2 ${prefix} ${sha} ${ord} ${sig} ${chunk}`;
};
const rows = [];
if (includeForged === "1") {
  const forgedB64 = Buffer.from("{\"operation\":\"preflight\",\"passed\":true,\"forged\":true}", "utf8").toString("base64");
  rows.push(["2026-12-05T00:00:00Z", `KRYPTO_EVIDENCE_V2 ${prefix} ${sha} 1/1 AAAA ${forgedB64}`]);
}
rows.push(["2026-12-05T00:00:01Z", mk("1/2", c1)]);
rows.push(["2026-12-05T00:00:02Z", mk("2/2", c2)]);
writeFileSync(out, JSON.stringify({
  tables: [{
    name: "PrimaryResult",
    columns: [{ name: "TimeGenerated", type: "datetime" }, { name: "Log_s", type: "string" }],
    rows,
  }],
}));
' "${out_file}" "${prefix}" "${priv_b64}" "${sha}" "${c1}" "${c2}" "${include_forged}"
}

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
export EVIDENCE_SIGNING_PUBLIC_KEY="${signing_pub_b64}"
export DOWNLOAD_EVIDENCE_LOG_TIMEOUT_SECONDS=10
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

# Case 2: Private-only storage retries past SEM0100, ignores forged unauthenticated rows, and reassembles Ed25519-signed chunks.
prefix2="dev/${release_sha}/preflight/run2-a1-preflight"
export FAKE_AZ_LOG="${tmpdir}/case2.log"
export FAKE_PNA="Disabled"
export FAKE_REST_MODE="sem0100-then-ok"
export FAKE_REST_COUNTER="${tmpdir}/case2.count"
export FAKE_REST_RESPONSE="${tmpdir}/case2.json"
write_signed_response "${FAKE_REST_RESPONSE}" "${prefix2}" "${signing_priv_b64}" "${report_sha}" "${chunk1}" "${chunk2}" 1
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

# Case 3: Rows signed with an untrusted/wrong key are rejected and never accepted.
prefix3="dev/${release_sha}/preflight/run3-a1-preflight"
export FAKE_AZ_LOG="${tmpdir}/case3.log"
export FAKE_REST_MODE="ok"
export FAKE_REST_COUNTER="${tmpdir}/case3.count"
export FAKE_REST_RESPONSE="${tmpdir}/case3.json"
write_signed_response "${FAKE_REST_RESPONSE}" "${prefix3}" "${wrong_priv_b64}" "${report_sha}" "${chunk1}" "${chunk2}" 0
if DOWNLOAD_EVIDENCE_LOG_TIMEOUT_SECONDS=1 bash "${download_script}" \
  --container-url "${container_url}" \
  --environment-name dev \
  --release-sha "${release_sha}" \
  --operation preflight \
  --job-execution-id run3-a1-preflight \
  --destination "${tmpdir}/out3" 2>"${tmpdir}/case3.err"; then
  echo "Expected rows signed with wrong key to fail closed." >&2
  exit 1
fi
grep -q "Timed out" "${tmpdir}/case3.err"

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
write_signed_response "${FAKE_REST_RESPONSE}" "${prefix7}" "${signing_priv_b64}" "${report_sha}" "${chunk1}" "${chunk2}" 0
bash "${download_script}" \
  --container-url "https://stkryptoprod02evid.blob.core.windows.net/evidence" \
  --environment-name prod \
  --release-sha "${release_sha}" \
  --operation production-verification \
  --job-execution-id run7-a1-pv \
  --destination "${tmpdir}/out7"
test "$(cat "${tmpdir}/out7/${prefix7}/report.json")" = "${report_json}"
grep -q 'ContainerName_s == \\"caj-prod-target-smoke\\"' "${FAKE_REST_QUERY_CAPTURE}"

# Case 8: Missing EVIDENCE_SIGNING_PUBLIC_KEY in private mode fails closed immediately.
export FAKE_AZ_LOG="${tmpdir}/case8.log"
export FAKE_PNA="Disabled"
if env -u EVIDENCE_SIGNING_PUBLIC_KEY \
  bash "${download_script}" \
  --container-url "${container_url}" \
  --environment-name dev \
  --release-sha "${release_sha}" \
  --operation preflight \
  --job-execution-id run8-a1-preflight \
  --destination "${tmpdir}/out8" 2>"${tmpdir}/case8.err"; then
  echo "Expected missing EVIDENCE_SIGNING_PUBLIC_KEY to fail closed." >&2
  exit 1
fi
grep -q "EVIDENCE_SIGNING_PUBLIC_KEY is required" "${tmpdir}/case8.err"

echo "PASS: download-evidence.sh public and Ed25519-authenticated Log Analytics readback self-tests passed."
