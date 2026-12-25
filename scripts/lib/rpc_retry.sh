#!/usr/bin/env bash
# rpc_retry.sh — shared by scripts/deploy and scripts/e2e. Sourceable only.

RPC_RETRY_ATTEMPTS="${RPC_RETRY_ATTEMPTS:-6}"
RPC_RETRY_WAIT_SECS="${RPC_RETRY_WAIT_SECS:-10}"

# rpc_retry CMD... — run a stellar CLI command, repeating it with a growing
# wait while the RPC node answers "preflight queue full; retry later". The node
# rejects the simulation before anything is submitted, so repeating even a
# state-changing call cannot apply it twice. Every other failure is returned
# straight away. Stdout and stderr stay separate and the exit status is CMD's.
rpc_retry() {
  local attempt out err rc
  err=$(mktemp)
  for (( attempt = 1; ; attempt++ )); do
    rc=0
    out=$(trap - ERR; "$@" 2>"$err") || rc=$?
    if [[ "$rc" -eq 0 ]] || (( attempt >= RPC_RETRY_ATTEMPTS )) \
      || ! grep -qi 'preflight queue full' "$err"; then
      break
    fi
    # Worded so that classify_failure.sh does not take a wait that worked out
    # for the reason a later step failed.
    printf '[retry] RPC node is overloaded (attempt %s of %s); waiting before retrying\n' \
      "$attempt" "$RPC_RETRY_ATTEMPTS" >&2
    sleep $(( attempt * RPC_RETRY_WAIT_SECS ))
  done
  cat "$err" >&2
  rm -f "$err"
  if [[ -n "$out" ]]; then printf '%s\n' "$out"; fi
  return "$rc"
}
