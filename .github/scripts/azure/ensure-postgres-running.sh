#!/usr/bin/env bash
# Ensures an existing Azure PostgreSQL Flexible Server is in the `Ready` state
# before Bicep deployments or database ops jobs run. Handles servers stopped by
# subscription auto-shutdown schedules without modifying passwords, SKUs,
# networking, or data. Fails closed on unsupported states or timeout.
set -euo pipefail

resource_group=""
server_name=""
timeout_seconds=600
poll_interval_seconds=15

while [ "$#" -gt 0 ]; do
  case "$1" in
    --resource-group)
      resource_group="${2:-}"
      shift 2
      ;;
    --server-name)
      server_name="${2:-}"
      shift 2
      ;;
    --timeout-seconds)
      timeout_seconds="${2:-}"
      shift 2
      ;;
    --poll-interval-seconds)
      poll_interval_seconds="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [ -z "${resource_group}" ] || ! [[ "${resource_group}" =~ ^[A-Za-z0-9._()-]+$ ]]; then
  echo "Invalid or missing --resource-group." >&2
  exit 2
fi
if [ -z "${server_name}" ] || ! [[ "${server_name}" =~ ^[A-Za-z0-9-]+$ ]]; then
  echo "Invalid or missing --server-name." >&2
  exit 2
fi
if ! [[ "${timeout_seconds}" =~ ^[1-9][0-9]*$ ]]; then
  echo "Invalid --timeout-seconds '${timeout_seconds}' (expected positive integer)." >&2
  exit 2
fi
if ! [[ "${poll_interval_seconds}" =~ ^[0-9]+$ ]]; then
  echo "Invalid --poll-interval-seconds '${poll_interval_seconds}' (expected non-negative integer)." >&2
  exit 2
fi

deadline=$(( $(date +%s) + timeout_seconds ))
start_issued=0

while true; do
  state="$(az postgres flexible-server show \
    --resource-group "${resource_group}" \
    --name "${server_name}" \
    --query state \
    --output tsv | tr -d '\r\n')"

  case "${state}" in
    Ready)
      echo "PostgreSQL server '${server_name}' in '${resource_group}' is Ready."
      exit 0
      ;;
    Stopped)
      if [ "${start_issued}" -eq 0 ]; then
        echo "PostgreSQL server '${server_name}' in '${resource_group}' is Stopped; issuing start..."
        az postgres flexible-server start \
          --resource-group "${resource_group}" \
          --name "${server_name}" \
          --no-wait
        start_issued=1
      else
        echo "PostgreSQL server '${server_name}' is still reporting Stopped after start request; waiting..."
      fi
      ;;
    Starting|Stopping|Updating)
      echo "PostgreSQL server '${server_name}' in '${resource_group}' is ${state}; waiting..."
      ;;
    *)
      echo "PostgreSQL server '${server_name}' in '${resource_group}' is in unsupported state '${state}'." >&2
      exit 1
      ;;
  esac

  now="$(date +%s)"
  if [ "${now}" -ge "${deadline}" ]; then
    echo "Timed out after ${timeout_seconds}s waiting for PostgreSQL server '${server_name}' to become Ready (last state: '${state}')." >&2
    exit 1
  fi

  if [ "${poll_interval_seconds}" -gt 0 ]; then
    sleep "${poll_interval_seconds}"
  fi
done
