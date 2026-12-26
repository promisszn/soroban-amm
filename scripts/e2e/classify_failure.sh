#!/usr/bin/env bash
# classify_failure.sh — decide whether a failed e2e run failed because of the
# network (infrastructure) or because of the code under test (regression).
#
# Usage:
#   bash scripts/e2e/classify_failure.sh e2e.log
set -Eeuo pipefail

log_file="${1:?usage: classify_failure.sh <log file>}"

SIGNATURES=(
  "RPC rate limit|(HTTP|status)[^0-9]{0,10}429|too many requests"
  "RPC unavailable|(HTTP|status)[^0-9]{0,10}(502|503|504)|service unavailable|bad gateway|gateway time-?out"
  "RPC overloaded|preflight queue full"
  "network connection failure|connection (refused|reset|closed)|could not resolve host|dns error|error sending request|operation timed out"
  "transaction not accepted by the network|TRY_AGAIN_LATER|transaction submission timeout|txTooLate|tx_too_late"
  "source account underfunded|txInsufficientBalance|tx_insufficient_balance|txInsufficientFee|tx_insufficient_fee"
  "source account used concurrently|txBadSeq|tx_bad_seq"
  "source account missing (network reset?)|txNoAccount|tx_no_source_account|Account not found"
)

if [[ ! -s "$log_file" ]]; then
  printf 'category=regression\nreason=no e2e output was captured\n'
  exit 0
fi

# Strip recovered attempts (lines immediately preceding a [retry] marker and
# lines preceding a [PASS] completion) and collect unrecovered failure windows.
# If at least one [FAIL] occurred, inspect each [FAIL] window independently so
# an explicit non-infrastructure assertion failure is never masked by an infra
# error elsewhere; if the run aborted before printing [FAIL], inspect the
# trailing unrecovered lines since the last [PASS]/[retry].
match_infra() {
  local block="$1" entry label pattern line
  for entry in "${SIGNATURES[@]}"; do
    label="${entry%%|*}"
    pattern="${entry#*|}"
    if line="$(grep -Eim1 -- "$pattern" <<<"$block")"; then
      line="$(tr -d '\r' <<<"$line" | cut -c1-200)"
      printf '%s — matched: %s' "$label" "$line"
      return 0
    fi
  done
  return 1
}

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

awk -v dir="$tmp_dir" '
  { sub(/\r$/, "") }
  /^\[retry\]/ { buf = ""; next }
  /^\[PASS\]/  { buf = ""; next }
  /^=== Running / || /^Summary$/ || /^E2E FAIL$/ { buf = ""; next }
  /^\[FAIL\]/ {
    n++
    printf "%s%s\n", buf, $0 > (dir "/fail_" n)
    close(dir "/fail_" n)
    buf = ""
    next
  }
  { buf = buf $0 "\n" }
  END {
    if (n == 0 && buf != "") {
      printf "%s", buf > (dir "/tail")
      close(dir "/tail")
    }
  }
' "$log_file"

first_infra_reason=""
non_infra_fail=""
shopt -s nullglob
fail_files=("$tmp_dir"/fail_*)
shopt -u nullglob

if (( ${#fail_files[@]} > 0 )); then
  for f in "${fail_files[@]}"; do
    block="$(cat "$f")"
    if reason="$(match_infra "$block")"; then
      [[ -z "$first_infra_reason" ]] && first_infra_reason="$reason"
    else
      non_infra_fail="$(grep -E '^\[FAIL\]' "$f" | head -n 1 | cut -c1-200 || true)"
      break
    fi
  done
  if [[ -z "$non_infra_fail" && -n "$first_infra_reason" ]]; then
    printf 'category=infrastructure\nreason=%s\n' "$first_infra_reason"
    exit 0
  fi
  printf 'category=regression\nreason=%s\n' "${non_infra_fail:-e2e suite failed without a recognised infrastructure error}"
  exit 0
fi

if [[ -f "$tmp_dir/tail" ]] && reason="$(match_infra "$(cat "$tmp_dir/tail")")"; then
  printf 'category=infrastructure\nreason=%s\n' "$reason"
  exit 0
fi

printf 'category=regression\nreason=e2e suite failed without a recognised infrastructure error\n'
