#!/usr/bin/env bash
# preflight.test.sh — offline checks for preflight.sh, with stellar and curl
# stubbed out. Run: bash scripts/e2e/preflight.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
mkdir "$scratch/bin"
FAILED=0
ADDRESS="G$(printf 'A%.0s' {1..55})"
export ADDRESS

cat > "$scratch/bin/stellar" <<'STUB'
#!/usr/bin/env bash
echo "warning: settings.dotenv_parent_resolution is not set" >&2
case "$KEYS_MODE" in
  ok) echo "$ADDRESS" ;;
  missing) echo "error: Failed to find config identity" >&2; exit 1 ;;
  garbage) echo "not an address" ;;
esac
STUB

cat > "$scratch/bin/curl" <<'STUB'
#!/usr/bin/env bash
out="" args="$*"
while (( $# )); do
  [[ "$1" == "-o" ]] && out="$2"
  shift
done
case "$args" in
  *getHealth*) echo '{"result":{"status":"healthy","latestLedger":1}}' ;;
  *getNetwork*) echo '{"result":{"passphrase":"stub","protocolVersion":30}}' ;;
  *"/accounts/$ADDRESS")
    echo '{"balances":[{"asset_type":"native","balance":"10000.0"}]}' > "$out"
    printf 200 ;;
  *) printf 400 ;;
esac
STUB
chmod +x "$scratch/bin/stellar" "$scratch/bin/curl"

# check NAME KEYS_MODE EXPECTED_EXIT EXPECTED_TEXT
check() {
  local out rc=0
  out="$(env -u GITHUB_OUTPUT -u SMOKE_RPC_URL -u SMOKE_HORIZON_URL -u SMOKE_MIN_BALANCE_XLM \
    PATH="$scratch/bin:$PATH" KEYS_MODE="$2" NETWORK=testnet STELLAR_NETWORK=testnet \
    SOURCE_ACCOUNT=ci-smoke bash "$HERE/preflight.sh" 2>&1)" || rc=$?
  if [[ "$rc" -eq "$3" && "$out" == *"$4"* ]]; then
    echo "ok   - $1"
  else
    printf 'FAIL - %s (exit %s)\n%s\n' "$1" "$rc" "$out"
    FAILED=1
  fi
}

check "a CLI warning on stderr does not end up in the address" ok 0 "source account $ADDRESS funded"
check "a missing identity reports the CLI's error" missing 75 "Failed to find config identity"
check "output that is not an address is rejected" garbage 75 "other than an account address"

exit "$FAILED"
