#!/usr/bin/env bash
# incentive_campaigns.sh — deploy Incentive Campaigns
# Sourceable module for deploy.sh

deploy_incentive_campaigns() {
  CURRENT_CONTRACT="incentive_campaigns"
  log "== incentive_campaigns =="

  local wasm
  wasm=$(wasm_path incentive_campaigns)

  if [[ -z "${GOVERNANCE_CONTRACT_ID:-}" ]]; then GOVERNANCE_CONTRACT_ID=$(get_persisted GOVERNANCE_CONTRACT_ID || echo ""); fi
  if [[ -z "${GOVERNANCE_CONTRACT_ID:-}" ]]; then
    warn "governance not deployed — skipping incentive_campaigns (requires governance)"
    return 0
  fi

  if should_skip_persisted "INCENTIVE_CAMPAIGNS_CONTRACT_ID"; then
    INCENTIVE_CAMPAIGNS_CONTRACT_ID=$(get_persisted INCENTIVE_CAMPAIGNS_CONTRACT_ID)
    log "skipping incentive_campaigns deploy (already at $INCENTIVE_CAMPAIGNS_CONTRACT_ID)"
  else
    if ! should_deploy "incentive_campaigns"; then
      log "skipping incentive_campaigns deploy (--only/--skip filter)"
      INCENTIVE_CAMPAIGNS_CONTRACT_ID=$(get_persisted INCENTIVE_CAMPAIGNS_CONTRACT_ID || echo "")
      if [[ -z "$INCENTIVE_CAMPAIGNS_CONTRACT_ID" ]]; then return 0; fi
    else
      CURRENT_STEP="deploy incentive_campaigns"
      log "deploying incentive_campaigns: $wasm"
      if [[ ! -f "$wasm" ]]; then
        warn "WASM not found: $wasm — skipping"
        return 0
      fi
      INCENTIVE_CAMPAIGNS_CONTRACT_ID=$(deploy_contract "$wasm")
      persist_var "INCENTIVE_CAMPAIGNS_CONTRACT_ID" "$INCENTIVE_CAMPAIGNS_CONTRACT_ID"
      log "incentive_campaigns: $INCENTIVE_CAMPAIGNS_CONTRACT_ID"
    fi
  fi

  export INCENTIVE_CAMPAIGNS_CONTRACT_ID
  if [[ -z "${INCENTIVE_CAMPAIGNS_CONTRACT_ID:-}" ]]; then return 0; fi

  if should_skip_persisted "INCENTIVE_CAMPAIGNS_INITIALIZED"; then
    log "skipping incentive_campaigns initialize (already done)"
    CURRENT_STEP="verify incentive_campaigns"
    verify_incentive_campaigns "$INCENTIVE_CAMPAIGNS_CONTRACT_ID" "$GOVERNANCE_CONTRACT_ID"
    return 0
  fi
  if ! should_deploy "incentive_campaigns"; then
    log "skipping incentive_campaigns initialize (--only/--skip filter)"
    return 0
  fi

  CURRENT_STEP="initialize incentive_campaigns"
  log "initializing incentive_campaigns governance=$GOVERNANCE_CONTRACT_ID"
  if invoke "$INCENTIVE_CAMPAIGNS_CONTRACT_ID" initialize --governance "$GOVERNANCE_CONTRACT_ID" >/dev/null 2>&1; then
    log "incentive_campaigns initialized"
  elif invoke_read "$INCENTIVE_CAMPAIGNS_CONTRACT_ID" get_governance >/dev/null 2>&1; then
    # A previous run initialized it but died before persisting the marker. The
    # verification below decides whether its governance is the intended one.
    log "incentive_campaigns already initialized"
  else
    die "failed to initialize incentive_campaigns at $INCENTIVE_CAMPAIGNS_CONTRACT_ID"
  fi

  # Verified before the marker is written, so a hijacked or half-initialized
  # instance is never recorded as done.
  CURRENT_STEP="verify incentive_campaigns"
  verify_incentive_campaigns "$INCENTIVE_CAMPAIGNS_CONTRACT_ID" "$GOVERNANCE_CONTRACT_ID"
  persist_var "INCENTIVE_CAMPAIGNS_INITIALIZED" "1"
}

# verify_incentive_campaigns ID EXPECTED_GOVERNANCE
# `initialize` takes no require_auth, so whoever calls it first picks the
# governance address. Read it back and abort the deploy if it is not ours.
verify_incentive_campaigns() {
  verify_contract_admin incentive_campaigns "$1" "$2" get_governance
}
