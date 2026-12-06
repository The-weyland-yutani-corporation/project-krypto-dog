#!/usr/bin/env bash
# Self-tests ensure-postgres-running.sh with a fake `az` command (no network).
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script_path="${script_dir}/../ensure-postgres-running.sh"
tmpdir="$(mktemp -d "${TMPDIR:-/tmp}/krypto-ensure-pg-test.XXXXXX")"

cleanup() {
  rm -rf "${tmpdir}"
}
trap cleanup EXIT

cat > "${tmpdir}/az" <<'FAKE_AZ'
#!/usr/bin/env bash
set -euo pipefail

state_file="${FAKE_AZ_STATE_FILE:?}"
log_file="${FAKE_AZ_LOG_FILE:?}"
printf '%s\n' "$*" >> "${log_file}"

if [ "$1 $2 $3" = "postgres flexible-server show" ]; then
  if [ ! -s "${state_file}" ]; then
    echo "${FAKE_AZ_FALLBACK_STATE:-Ready}"
    exit 0
  fi
  current="$(head -n 1 "${state_file}")"
  tail -n +2 "${state_file}" > "${state_file}.next"
  mv "${state_file}.next" "${state_file}"
  echo "${current}"
  exit 0
fi

if [ "$1 $2 $3" = "postgres flexible-server start" ]; then
  if [ "${FAKE_AZ_START_FAIL:-0}" = "1" ]; then
    echo "Simulated start failure" >&2
    exit 1
  fi
  exit 0
fi

echo "Unexpected az command: $*" >&2
exit 99
FAKE_AZ
chmod +x "${tmpdir}/az"

run_case() {
  local name="$1"
  shift
  : > "${tmpdir}/log"
  PATH="${tmpdir}:${PATH}" \
    FAKE_AZ_STATE_FILE="${tmpdir}/states" \
    FAKE_AZ_LOG_FILE="${tmpdir}/log" \
    bash "${script_path}" "$@"
}

# 1. Already Ready: exits 0 without calling start.
printf 'Ready\n' > "${tmpdir}/states"
run_case "ready" --resource-group rg-krypto-prod --server-name psql-krypto-prod02 --timeout-seconds 5 --poll-interval-seconds 0
if grep -q "flexible-server start" "${tmpdir}/log"; then
  echo "FAIL: Ready server should not invoke start" >&2
  exit 1
fi

# 2. Stopped -> transient Stopped -> Starting -> Ready: calls start exactly once with --no-wait.
printf 'Stopped\nStopped\nStarting\nReady\n' > "${tmpdir}/states"
run_case "stopped" --resource-group rg-krypto-prod --server-name psql-krypto-prod02 --timeout-seconds 5 --poll-interval-seconds 0
start_count="$(grep -c "postgres flexible-server start --resource-group rg-krypto-prod --name psql-krypto-prod02 --no-wait" "${tmpdir}/log")"
if [ "${start_count}" -ne 1 ]; then
  echo "FAIL: Expected exactly 1 start call, got ${start_count}" >&2
  exit 1
fi

# 3. Stopping -> Stopped -> Starting -> Ready: waits for Stopped, then starts once.
printf 'Stopping\nStopped\nStarting\nReady\n' > "${tmpdir}/states"
run_case "stopping" --resource-group rg-krypto-dev --server-name psql-krypto-dev02 --timeout-seconds 5 --poll-interval-seconds 0
start_count="$(grep -c "postgres flexible-server start --resource-group rg-krypto-dev --name psql-krypto-dev02 --no-wait" "${tmpdir}/log")"
if [ "${start_count}" -ne 1 ]; then
  echo "FAIL: Expected exactly 1 start call after Stopping, got ${start_count}" >&2
  exit 1
fi

# 4. Unsupported state fails closed without calling start.
printf 'Disabled\n' > "${tmpdir}/states"
if run_case "disabled" --resource-group rg-krypto-prod --server-name psql-krypto-prod02 --timeout-seconds 5 --poll-interval-seconds 0 >/dev/null 2>&1; then
  echo "FAIL: Unsupported state must fail closed" >&2
  exit 1
fi
if grep -q "flexible-server start" "${tmpdir}/log"; then
  echo "FAIL: Unsupported state should not invoke start" >&2
  exit 1
fi

# 5. Timeout fails closed when server stays Starting.
printf 'Starting\n' > "${tmpdir}/states"
if FAKE_AZ_FALLBACK_STATE="Starting" run_case "timeout" --resource-group rg-krypto-prod --server-name psql-krypto-prod02 --timeout-seconds 1 --poll-interval-seconds 1 >/dev/null 2>&1; then
  echo "FAIL: Stuck Starting server must time out" >&2
  exit 1
fi

# 6. Invalid arguments fail closed.
if bash "${script_path}" --resource-group rg-krypto-prod >/dev/null 2>&1; then
  echo "FAIL: Missing --server-name must fail" >&2
  exit 1
fi
if bash "${script_path}" --resource-group rg-krypto-prod --server-name psql-krypto-prod02 --timeout-seconds 0 >/dev/null 2>&1; then
  echo "FAIL: Zero --timeout-seconds must fail" >&2
  exit 1
fi

echo "All ensure-postgres-running.sh self-tests passed."
