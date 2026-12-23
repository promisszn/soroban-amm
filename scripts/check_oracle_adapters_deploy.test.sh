#!/usr/bin/env bash
# Exercise the oracle_adapters deploy module against a stub `stellar` CLI, so no
# network or key is needed. The stub answers `stellar contract invoke ... --
# <function>` from files in $STUB_DIR and logs every call to $STUB_DIR/calls.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/bin"
touch "$scratch/stub.wasm"

cat > "$scratch/bin/stellar" <<'STUB'
#!/usr/bin/env bash
if [[ "$2" == deploy ]]; then
  echo deploy >> "$STUB_DIR/calls"
  printf 'C%s\n' "$(printf 'E%.0s' $(seq 1 55))"
  exit 0
fi
fn=""
seen=0
for arg in "$@"; do
  if [[ $seen == 1 ]]; then fn="$arg"; break; fi
  if [[ "$arg" == "--" ]]; then seen=1; fi
done
echo "$fn" >> "$STUB_DIR/calls"
if [[ -f "$STUB_DIR/$fn.out" ]]; then
  cat "$STUB_DIR/$fn.out"
  exit 0
fi
echo "error: simulation failed" >&2
exit 1
STUB
chmod +x "$scratch/bin/stellar"

# 56-character strkey-shaped addresses (G/C + 55 characters of [A-Z2-7]).
rep() { printf "$1%.0s" $(seq 1 55); }
ADMIN="G$(rep A)"
OTHER_ADMIN="G$(rep C)"
FACTORY="C$(rep B)"
CONSUMER="C$(rep F)"
OTHER="C$(rep D)"

count=0
new_case() {
  count=$((count + 1))
  export STUB_DIR="$scratch/case$count"
  mkdir "$STUB_DIR"
  touch "$STUB_DIR/calls"
}

# run [SKIP|ONLY contract]: runs the real module in a subshell so a `die`
# cannot end this script.
run() {
  (
    export PATH="$scratch/bin:$PATH"
    export NETWORK=testnet SOURCE_ACCOUNT=stub VERIFY_RETRY_DELAY=0
    export DEPLOY_ENV="$STUB_DIR/deploy.env"
    # shellcheck source=/dev/null
    source "$here/deploy/common.sh"
    # shellcheck source=/dev/null
    source "$here/deploy/oracle_adapters.sh"
    wasm_path() { echo "$scratch/stub.wasm"; }
    ADMIN_ADDRESS="$ADMIN"
    # Only in the env file, so this also covers loading persisted dependencies.
    persist_var FACTORY_CONTRACT_ID "$FACTORY"
    persist_var TWAP_CONSUMER_CONTRACT_ID "$CONSUMER"
    unset FACTORY_CONTRACT_ID TWAP_CONSUMER_CONTRACT_ID
    if [[ "${1:-}" == SKIP ]]; then SKIP_FILTER=("$2"); fi
    if [[ "${1:-}" == ONLY ]]; then ONLY_FILTER=("$2"); fi
    deploy_oracle_adapters
  ) > "$scratch/output" 2>&1
}

fail() {
  echo "FAIL: $1" >&2
  cat "$scratch/output" >&2
  exit 1
}
accepts() {
  local label="$1"
  shift
  run "$@" || fail "$label was rejected"
  echo "PASS: $label"
}
rejects() {
  if run; then fail "$1 was accepted"; fi
  grep -q "$2" "$scratch/output" || fail "$1 failed with an unexpected message"
  if marked; then fail "$1 persisted the initialized marker"; fi
  echo "PASS: $1"
}
marked() { grep -q '_ADAPTER_INITIALIZED' "$STUB_DIR/deploy.env" 2>/dev/null; }

config() { printf '["%s","%s","Amm","1800","3600"]\n' "$1" "$2" > "$STUB_DIR/get_config.out"; }

new_case
touch "$STUB_DIR/initialize.out"
echo "$ADMIN" > "$STUB_DIR/get_admin.out"
config "$FACTORY" "$CONSUMER"
accepts "matching admin, factory and consumer"
for key in AMM_TWAP_ADAPTER CL_TWAP_ADAPTER; do
  grep -q "${key}_CONTRACT_ID" "$STUB_DIR/deploy.env" || fail "$key id was not persisted"
  grep -q "${key}_INITIALIZED" "$STUB_DIR/deploy.env" || fail "$key marker was not persisted"
done
accepts "rerun of a finished deploy"
[[ "$(grep -c '^deploy$' "$STUB_DIR/calls")" == 2 ]] || fail "rerun deployed again"
[[ "$(grep -c '^initialize$' "$STUB_DIR/calls")" == 2 ]] || fail "rerun initialized again"

new_case
echo "$ADMIN" > "$STUB_DIR/get_admin.out"
config "$FACTORY" "$CONSUMER"
accepts "retry after an earlier run initialized the contracts"

new_case
touch "$STUB_DIR/initialize.out"
echo "$OTHER_ADMIN" > "$STUB_DIR/get_admin.out"
config "$FACTORY" "$CONSUMER"
rejects "front-run admin" "admin mismatch"

new_case
touch "$STUB_DIR/initialize.out"
echo "$ADMIN" > "$STUB_DIR/get_admin.out"
config "$OTHER" "$CONSUMER"
rejects "front-run factory" "factory mismatch"

new_case
touch "$STUB_DIR/initialize.out"
echo "$ADMIN" > "$STUB_DIR/get_admin.out"
config "$FACTORY" "$OTHER"
rejects "front-run consumer" "consumer mismatch"

new_case
touch "$STUB_DIR/initialize.out"
echo "$ADMIN" > "$STUB_DIR/get_admin.out"
rejects "unreadable config" "get_config returned nothing after retries"

new_case
rejects "failed initialize" "failed to initialize Amm oracle adapter"

new_case
accepts "--skip oracle_adapters" SKIP oracle_adapters
[[ ! -s "$STUB_DIR/calls" ]] || fail "--skip still called stellar"

new_case
accepts "--only factory" ONLY factory
[[ ! -s "$STUB_DIR/calls" ]] || fail "--only factory still called stellar"

echo "all oracle_adapters deploy verification checks passed"
