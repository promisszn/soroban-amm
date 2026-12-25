#!/usr/bin/env bash
# rpc_retry.test.sh — offline checks for the RPC retry, for deploy failures
# being logged, and for how such failures are classified.
# Run: bash scripts/e2e/rpc_retry.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT
mkdir "$SCRATCH/bin"
FAILED=0

# stellar stub: the first $BUSY calls fail as an overloaded node would; after
# that, $MODE decides.
cat > "$SCRATCH/bin/stellar" <<'STUB'
#!/usr/bin/env bash
n=$(cat "$CALLS"); echo $(( n + 1 )) > "$CALLS"
if (( n < BUSY )); then
  echo 'error: ErrorObject { code: ServerError(-32004), message: "preflight queue full; retry later", data: None }' >&2
  exit 1
fi
if [[ "$MODE" == fail ]]; then echo 'error: Error(Contract, #7)' >&2; exit 3; fi
echo progress >&2
echo '"result"'
STUB
chmod +x "$SCRATCH/bin/stellar"
export PATH="$SCRATCH/bin:$PATH" CALLS="$SCRATCH/calls"
export NETWORK=testnet SOURCE_ACCOUNT=stub RPC_RETRY_ATTEMPTS=3 RPC_RETRY_WAIT_SECS=0

# check NAME WANT_RC WANT_CALLS WANT_OUT WANT_ERR BUSY MODE LIB CMD...
check() {
  local name="$1" want_rc="$2" want_calls="$3" want_out="$4" want_err="$5" lib="$8" rc=0 out err
  export BUSY="$6" MODE="$7"
  shift 8
  echo 0 > "$CALLS"
  out=$(source "$HERE/$lib"; set +e; "$@" 2>"$SCRATCH/err"); rc=$?
  err=$(cat "$SCRATCH/err")
  if [[ "$rc" == "$want_rc" && "$(cat "$CALLS")" == "$want_calls" && "$out" == "$want_out" && "$err" == *"$want_err"* ]]; then
    echo "ok   - $name"
  else
    printf 'FAIL - %s: rc=%s calls=%s out=%s err=%s\n' "$name" "$rc" "$(cat "$CALLS")" "$out" "$err"
    FAILED=1
  fi
}

DEPLOY=../deploy/common.sh
check "deploy: an overloaded node is retried" 0 3 '"result"' '[retry]' 2 ok "$DEPLOY" invoke CID ping
check "deploy: the retry gives up and says why" 1 3 '' 'preflight queue full' 9 ok "$DEPLOY" invoke CID ping
check "deploy: a contract error is not retried" 3 1 '' 'Error(Contract, #7)' 0 fail "$DEPLOY" invoke CID ping
check "deploy: invoke_quiet is silent on success" 0 1 '' '' 0 ok "$DEPLOY" invoke_quiet CID ping
check "deploy: invoke_quiet logs the reason of a failure" 3 1 '' 'Error(Contract, #7)' 0 fail "$DEPLOY" invoke_quiet CID ping
check "deploy: invoke_quiet names the call" 3 1 '' 'ping on CID failed' 0 fail "$DEPLOY" invoke_quiet CID ping
check "e2e: an overloaded node is retried" 0 3 '"result"' '[retry]' 2 ok common.sh invoke CID ping
check "e2e: overload does not count as a rejection" 1 3 '' 'never asked' 99 ok common.sh expect_fail label invoke CID ping

# A wait that worked out must not decide how a later failure is classified.
classify() {
  local name="$1" want="$2"
  bash "$HERE/classify_failure.sh" "$SCRATCH/log" > "$SCRATCH/class"
  if grep -q "^category=$want$" "$SCRATCH/class"; then
    echo "ok   - $name"
  else
    echo "FAIL - $name: $(cat "$SCRATCH/class")"
    FAILED=1
  fi
}
export BUSY=1 MODE=fail
echo 0 > "$CALLS"
( source "$HERE/$DEPLOY"; set +e; invoke CID ping ) > "$SCRATCH/log" 2>&1
echo '[FAIL] deploy script failed' >> "$SCRATCH/log"
classify "a contract error after a successful retry is a regression" regression
export BUSY=99
echo 0 > "$CALLS"
( source "$HERE/$DEPLOY"; set +e; invoke CID ping ) > "$SCRATCH/log" 2>&1
classify "a node that stays overloaded is infrastructure" infrastructure
echo '❌ error: transaction submission timeout' > "$SCRATCH/log"
classify "a submission timeout is infrastructure" infrastructure

exit "$FAILED"
