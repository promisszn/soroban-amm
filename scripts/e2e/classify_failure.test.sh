#!/usr/bin/env bash
# classify_failure.test.sh — offline unit tests for classify_failure.sh.
# Run: bash scripts/e2e/classify_failure.test.sh
set -Eeuo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLASSIFY="$HERE/classify_failure.sh"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
FAILED=0

pass_test() { printf 'ok   - %s\n' "$*"; }
fail_test() { printf 'FAIL - %s\n' "$*" >&2; FAILED=1; }

assert_class() {
  local name="$1" want_cat="$2" want_reason_sub="$3" content="$4"
  local log_f="$TMP_DIR/case.log" out
  printf '%s' "$content" >"$log_f"
  out="$(bash "$CLASSIFY" "$log_f")"
  if ! grep -qxF "category=${want_cat}" <<<"$out"; then
    fail_test "$name: expected category=${want_cat}, got: $out"
    return
  fi
  if [[ -n "$want_reason_sub" ]] && ! grep -qF "$want_reason_sub" <<<"$out"; then
    fail_test "$name: reason missing '$want_reason_sub', got: $out"
    return
  fi
  pass_test "$name"
}

# 1. Empty log -> regression
assert_class "empty log classifies as regression" "regression" "no e2e output was captured" ""

# 2. Recovered Account not found + [retry] + [PASS] followed by [FAIL] assertion -> regression
assert_class "recovered Account not found before [PASS] and later [FAIL] is regression" \
  "regression" "[FAIL] v2: swap output: expected value within 100..105, got 80" \
$'error: Account not found\n[retry] e2e-src: RPC node has not seen the account yet; waiting, then retrying\n[PASS] token: mint succeeded\n[FAIL] v2: swap output: expected value within 100..105, got 80\n'

# 3. Recovered TxBadSeq + [retry] in same flow without intermediate [PASS] before assertion [FAIL] -> regression
assert_class "recovered TxBadSeq in same flow before contract assertion [FAIL] is regression" \
  "regression" "[FAIL] router: slippage bound violated" \
$'error: transaction submission failed: TxBadSeq\n[retry] e2e-src: stale account sequence (TxBadSeq); waiting a ledger, then retrying\n[FAIL] router: slippage bound violated\n'

# 4. Unrecovered HTTP 429 causing failure -> infrastructure
assert_class "unrecovered HTTP 429 classifies as infrastructure" \
  "infrastructure" "RPC rate limit" \
$'[PASS] v2: init\nerror: RPC responded with HTTP 429 Too Many Requests\n[FAIL] factory: command failed at common.sh:310: stellar contract invoke\n'

# 5. Exhausted retries ending in unrecovered 503 -> infrastructure
assert_class "exhausted retries ending in HTTP 503 classifies as infrastructure" \
  "infrastructure" "RPC unavailable" \
$'[retry] deploy of amm: transient RPC failure (attempt 5 of 6); waiting before retrying\n[FAIL] deploy of amm failed: status 503 Service Unavailable\n'

# 6. Unrecovered txInsufficientBalance / connection refused without [FAIL] banner -> infrastructure
assert_class "unrecovered txInsufficientBalance classifies as infrastructure" \
  "infrastructure" "source account underfunded" \
$'[PASS] token: deploy\nerror: txInsufficientBalance\n'

assert_class "unrecovered connection refused classifies as infrastructure" \
  "infrastructure" "network connection failure" \
$'curl: (7) Failed to connect: connection refused\n'

# 7. Plain contract error [FAIL] -> regression
assert_class "plain contract error [FAIL] classifies as regression" \
  "regression" "[FAIL] cl: Error(Contract, #12)" \
$'[PASS] cl: pool initialized\nError(Contract, #12)\n[FAIL] cl: Error(Contract, #12)\n'

# 8. Mixed multi-flow failure (one infra fail + one assertion fail) -> regression (never masked)
assert_class "mixed infra failure and contract assertion failure reports regression" \
  "regression" "[FAIL] governance: proposal quorum check failed" \
$'HTTP 503 Service Unavailable\n[FAIL] twap: deploy failed\n[FAIL] governance: proposal quorum check failed\n'

exit "$FAILED"
