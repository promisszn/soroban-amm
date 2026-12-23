#!/usr/bin/env bash
# oracle_adapters.sh - deploy AMM and CL TWAP source adapters.
# Sourceable module for deploy.sh
#
# Depends on: factory, twap_consumer.

deploy_oracle_adapters() {
  CURRENT_CONTRACT="oracle_adapters"
  log "== oracle_adapters =="

  if ! should_deploy "oracle_adapters"; then
    log "skipping oracle_adapters (--only/--skip filter)"
    return 0
  fi

  if [[ -z "${FACTORY_CONTRACT_ID:-}" ]]; then FACTORY_CONTRACT_ID=$(get_persisted FACTORY_CONTRACT_ID || echo ""); fi
  if [[ -z "${TWAP_CONSUMER_CONTRACT_ID:-}" ]]; then TWAP_CONSUMER_CONTRACT_ID=$(get_persisted TWAP_CONSUMER_CONTRACT_ID || echo ""); fi
  if [[ -z "${FACTORY_CONTRACT_ID:-}" || -z "${TWAP_CONSUMER_CONTRACT_ID:-}" ]]; then
    warn "factory or twap_consumer missing - skipping oracle adapters"
    return 0
  fi

  local wasm
  wasm=$(wasm_path oracle_adapters)
  if [[ ! -f "$wasm" ]]; then
    warn "WASM not found: $wasm - skipping"
    return 0
  fi

  deploy_oracle_adapter AMM_TWAP_ADAPTER "$wasm" Amm '[]'
  deploy_oracle_adapter CL_TWAP_ADAPTER "$wasm" ConcentratedLiquidity '["1","5","30","100"]'

  export AMM_TWAP_ADAPTER_CONTRACT_ID CL_TWAP_ADAPTER_CONTRACT_ID
  log "oracle adapters: AMM=$AMM_TWAP_ADAPTER_CONTRACT_ID CL=$CL_TWAP_ADAPTER_CONTRACT_ID"
}

# deploy_oracle_adapter PREFIX WASM MODE FEE_TIERS
# Deploys, initializes and verifies one adapter, tracking it in
# PREFIX_CONTRACT_ID and PREFIX_INITIALIZED.
deploy_oracle_adapter() {
  local prefix="$1" wasm="$2" mode="$3" fee_tiers="$4"
  local id_key="${prefix}_CONTRACT_ID" init_key="${prefix}_INITIALIZED"
  local adapter_id

  if should_skip_persisted "$id_key"; then
    adapter_id=$(get_persisted "$id_key")
    printf -v "$id_key" '%s' "$adapter_id"
    log "skipping $mode oracle adapter deploy (already at $adapter_id)"
  else
    CURRENT_STEP="deploy $mode oracle adapter"
    adapter_id=$(deploy_contract "$wasm")
    persist_var "$id_key" "$adapter_id"
  fi

  if should_skip_persisted "$init_key"; then
    log "skipping $mode oracle adapter initialize (already done)"
    CURRENT_STEP="verify $mode oracle adapter"
    verify_oracle_adapter "$adapter_id" "$ADMIN_ADDRESS" "$FACTORY_CONTRACT_ID" "$TWAP_CONSUMER_CONTRACT_ID"
    return 0
  fi

  CURRENT_STEP="initialize $mode oracle adapter"
  if invoke "$adapter_id" initialize \
    --admin "$ADMIN_ADDRESS" --factory "$FACTORY_CONTRACT_ID" \
    --consumer "$TWAP_CONSUMER_CONTRACT_ID" --mode "$mode" \
    --window_seconds 1800 --max_age_seconds 3600 --fee_tiers "$fee_tiers" >/dev/null 2>&1; then
    log "$mode oracle adapter initialized"
  elif invoke_read "$adapter_id" get_admin >/dev/null 2>&1; then
    # A previous run initialized it but died before persisting the marker. The
    # verification below decides whether its values are the intended ones.
    log "$mode oracle adapter already initialized"
  else
    die "failed to initialize $mode oracle adapter at $adapter_id"
  fi

  # Verified before the marker is written, so a hijacked or half-initialized
  # instance is never recorded as done.
  CURRENT_STEP="verify $mode oracle adapter"
  verify_oracle_adapter "$adapter_id" "$ADMIN_ADDRESS" "$FACTORY_CONTRACT_ID" "$TWAP_CONSUMER_CONTRACT_ID"
  persist_var "$init_key" "1"
}

# verify_oracle_adapter ID EXPECTED_ADMIN EXPECTED_FACTORY EXPECTED_CONSUMER
# `initialize` takes no require_auth, so whoever calls it first picks the
# admin, factory and consumer. Read all three back and abort the deploy on any
# difference. get_config returns (factory, consumer, mode, window, max_age).
verify_oracle_adapter() {
  local adapter_id="$1" expected_admin="$2" expected_factory="$3" expected_consumer="$4"
  verify_contract_admin oracle_adapter "$adapter_id" "$expected_admin" get_admin
  local out addresses factory consumer
  out=$(read_back oracle_adapter "$adapter_id" get_config) \
    || die "oracle_adapter $adapter_id get_config returned nothing after retries - contract is not initialized"
  addresses=$(printf '%s\n' "$out" | grep -Eo 'C[A-Z2-7]{55}' || true)
  factory=$(printf '%s\n' "$addresses" | sed -n 1p)
  consumer=$(printf '%s\n' "$addresses" | sed -n 2p)
  if [[ -z "$factory" || -z "$consumer" ]]; then
    die "oracle_adapter $adapter_id get_config returned no factory or consumer address"
  fi
  if [[ "$factory" != "$expected_factory" ]]; then
    die "oracle_adapter $adapter_id factory mismatch: expected $expected_factory got $factory - possible front-run, aborting deploy"
  fi
  if [[ "$consumer" != "$expected_consumer" ]]; then
    die "oracle_adapter $adapter_id consumer mismatch: expected $expected_consumer got $consumer - possible front-run, aborting deploy"
  fi
  log "verified oracle_adapter $adapter_id config (admin, factory, consumer)"
}
