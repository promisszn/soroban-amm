#!/usr/bin/env bash
# oracle_aggregator.sh — deploy Oracle Aggregator
# Sourceable module for deploy.sh

deploy_oracle_aggregator() {
  CURRENT_CONTRACT="oracle_aggregator"
  log "== oracle_aggregator =="

  local wasm
  wasm=$(wasm_path oracle_aggregator)

  if should_skip_persisted "ORACLE_AGGREGATOR_CONTRACT_ID"; then
    ORACLE_AGGREGATOR_CONTRACT_ID=$(get_persisted ORACLE_AGGREGATOR_CONTRACT_ID)
    log "skipping oracle_aggregator deploy (already at $ORACLE_AGGREGATOR_CONTRACT_ID)"
  else
    if ! should_deploy "oracle_aggregator"; then
      log "skipping oracle_aggregator deploy (--only/--skip filter)"
      ORACLE_AGGREGATOR_CONTRACT_ID=$(get_persisted ORACLE_AGGREGATOR_CONTRACT_ID || echo "")
      if [[ -z "$ORACLE_AGGREGATOR_CONTRACT_ID" ]]; then return 0; fi
    else
      CURRENT_STEP="deploy oracle_aggregator"
      log "deploying oracle_aggregator: $wasm"
      if [[ ! -f "$wasm" ]]; then
        warn "WASM not found: $wasm — skipping"
        return 0
      fi
      ORACLE_AGGREGATOR_CONTRACT_ID=$(deploy_contract "$wasm")
      persist_var "ORACLE_AGGREGATOR_CONTRACT_ID" "$ORACLE_AGGREGATOR_CONTRACT_ID"
      log "oracle_aggregator: $ORACLE_AGGREGATOR_CONTRACT_ID"
    fi
  fi

  export ORACLE_AGGREGATOR_CONTRACT_ID
  if [[ -z "${ORACLE_AGGREGATOR_CONTRACT_ID:-}" ]]; then return 0; fi

  if should_skip_persisted "ORACLE_AGGREGATOR_INITIALIZED"; then
    log "skipping oracle_aggregator initialize (already done)"
    CURRENT_STEP="verify oracle_aggregator"
    verify_oracle_aggregator "$ORACLE_AGGREGATOR_CONTRACT_ID" "$ADMIN_ADDRESS"
    return 0
  fi
  if ! should_deploy "oracle_aggregator"; then
    log "skipping oracle_aggregator initialize (--only/--skip filter)"
    return 0
  fi

  CURRENT_STEP="initialize oracle_aggregator"
  log "initializing oracle_aggregator admin=$ADMIN_ADDRESS staleness=$DEFAULT_ORACLE_MAX_STALENESS_SECS"
  if invoke "$ORACLE_AGGREGATOR_CONTRACT_ID" initialize --admin "$ADMIN_ADDRESS" --max_staleness_seconds "$DEFAULT_ORACLE_MAX_STALENESS_SECS" >/dev/null 2>&1; then
    log "oracle_aggregator initialized"
  elif invoke_read "$ORACLE_AGGREGATOR_CONTRACT_ID" get_admin >/dev/null 2>&1; then
    # A previous run initialized it but died before persisting the marker. The
    # verification below decides whether its admin is the intended one.
    log "oracle_aggregator already initialized"
  else
    die "failed to initialize oracle_aggregator at $ORACLE_AGGREGATOR_CONTRACT_ID"
  fi

  # Verified before the marker is written, so a hijacked or half-initialized
  # instance is never recorded as done.
  CURRENT_STEP="verify oracle_aggregator"
  verify_oracle_aggregator "$ORACLE_AGGREGATOR_CONTRACT_ID" "$ADMIN_ADDRESS"
  persist_var "ORACLE_AGGREGATOR_INITIALIZED" "1"
}

# verify_oracle_aggregator ID EXPECTED_ADMIN
# `initialize` can be front-run, so read the admin back and abort the deploy
# if it is not ours.
verify_oracle_aggregator() {
  verify_contract_admin oracle_aggregator "$1" "$2" get_admin
}
