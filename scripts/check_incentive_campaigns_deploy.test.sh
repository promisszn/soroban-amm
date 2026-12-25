#!/usr/bin/env bash
# Exercise the incentive_campaigns deploy module against a stub `stellar` CLI, so no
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
GOVERNANCE="C$(rep B)"
OTHER_GOVERNANCE="C$(rep D)"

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
    source "$here/deploy/incentive_campaigns.sh"
    wasm_path() { echo "$scratch/stub.wasm"; }
    ADMIN_ADDRESS="$ADMIN"
    GOVERNANCE_CONTRACT_ID="$GOVERNANCE"
    if [[ "${1:-}" == SKIP ]]; then SKIP_FILTER=("$2"); fi
    if [[ "${1:-}" == ONLY ]]; then ONLY_FILTER=("$2"); fi
    deploy_incentive_campaigns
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
marked() { grep -q 'INCENTIVE_CAMPAIGNS_INITIALIZED' "$STUB_DIR/deploy.env" 2>/dev/null; }

new_case
touch "$STUB_DIR/initialize.out"
echo "$GOVERNANCE" > "$STUB_DIR/get_governance.out"
accepts "matching governance"
marked || fail "a verified deploy did not persist the marker"
accepts "rerun of a finished deploy"
[[ "$(grep -c '^initialize$' "$STUB_DIR/calls")" == 1 ]] || fail "rerun initialized again"
if grep -q 'get_next_campaign_id' "$STUB_DIR/calls"; then fail "get_next_campaign_id was invoked"; fi

echo "$OTHER_GOVERNANCE" > "$STUB_DIR/get_governance.out"
if run; then fail "a hijacked governance was accepted on rerun"; fi
echo "PASS: rerun still verifies the governance"

new_case
echo "$GOVERNANCE" > "$STUB_DIR/get_governance.out"
accepts "retry after an earlier run initialized the contract"
marked || fail "an idempotent retry did not persist the marker"

new_case
touch "$STUB_DIR/initialize.out"
echo "$OTHER_GOVERNANCE" > "$STUB_DIR/get_governance.out"
rejects "front-run governance" "admin mismatch"

new_case
touch "$STUB_DIR/initialize.out" "$STUB_DIR/get_governance.out"
rejects "empty governance" "returned no address"

new_case
rejects "failed initialize" "failed to initialize incentive_campaigns"

new_case
accepts "--skip incentive_campaigns" SKIP incentive_campaigns
[[ ! -s "$STUB_DIR/calls" ]] || fail "--skip still called stellar"

echo "all incentive_campaigns deploy verification checks passed"
