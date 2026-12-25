#!/usr/bin/env bash
# batch_auction.sh — end-to-end flow for the batch auction: escrow, cancel, and
# settlement through a real AMM pool and a real concentrated-liquidity pool.
#
# Settlement is the part only a live network proves. The auction swaps with
# tokens it holds itself, so it has to authorize each pool to pull them; a
# contract cannot sign, and a mocked environment can wave that through. The CL
# order stops at a price limit, because a partial fill pulls less than the
# order's amount and the authorization has to match exactly.
#
# Self-contained: deploys its own tokens, factory, pools and auction, so it
# runs without deploy.sh:
#   bash scripts/e2e/batch_auction.sh
set -Eeuo pipefail

run_batch_auction_flow() {
  CURRENT_FLOW="batch_auction"

  local trader="$SOURCE_PUBLIC_KEY"
  local seed="${AUCTION_POOL_SEED:-10000000}"
  local amount_in="${AUCTION_AMOUNT_IN:-100000}"
  local cl_amount_in="${AUCTION_CL_AMOUNT_IN:-1000000}"
  local window=5

  # ── fixtures ────────────────────────────────────────────────────────────
  local ta tb factory amm_pool cl_pool
  ta=$(e2e_new_token BAA)
  tb=$(e2e_new_token BAB)
  factory=$(e2e_new_factory)
  amm_pool=$(e2e_new_seeded_pool "$factory" "$ta" "$tb" "$seed")

  cl_pool=$(e2e_deploy concentrated_liquidity)
  invoke "$cl_pool" initialize --admin "$trader" --token_a "$ta" --token_b "$tb" \
    --fee_bps 30 --initial_tick 0 --tick_spacing 10 >/dev/null
  invoke "$ta" mint --to "$trader" --amount $(( seed * 2 )) >/dev/null
  invoke "$tb" mint --to "$trader" --amount $(( seed * 2 )) >/dev/null
  invoke "$cl_pool" mint_position --provider "$trader" --lower_tick=-1000 --upper_tick=1000 \
    --amount_a_desired "$seed" --amount_b_desired "$seed" --min_a 0 --min_b 0 \
    --deadline $(( $(date +%s) + 300 )) >/dev/null

  local auction
  auction=$(e2e_deploy batch_auction)
  invoke "$auction" initialize --admin "$trader" --batch_window_secs "$window" >/dev/null
  invoke "$auction" add_venue --admin "$trader" --pool "$amm_pool" --pool_type '"Amm"' >/dev/null
  invoke "$auction" add_venue --admin "$trader" --pool "$cl_pool" --pool_type '"Cl"' >/dev/null
  assert_eq "batch_auction: AMM venue is registered" \
    '@cmd:invoke "$auction" is_venue_allowed --pool "$amm_pool"' "true"
  assert_eq "batch_auction: CL venue is registered" \
    '@cmd:invoke "$auction" is_venue_allowed --pool "$cl_pool"' "true"

  local a_start b_start
  a_start=$(balance_of "$ta" "$trader")
  b_start=$(balance_of "$tb" "$trader")

  # ── escrow and cancel ───────────────────────────────────────────────────
  local order_id
  order_id=$(invoke "$auction" submit_order --trader "$trader" --pool "$amm_pool" \
    --token_in "$ta" --token_out "$tb" --amount_in "$amount_in" --min_out 0 \
    --deadline $(( $(date +%s) + 600 )) | parse_i128)
  assert_eq "batch_auction: submitting escrows the input" \
    '@cmd:balance_of "$ta" "$auction"' "$amount_in"
  invoke "$auction" cancel_order --trader "$trader" --order_id "$order_id" >/dev/null
  assert_eq "batch_auction: cancelling returns the escrow" \
    '@cmd:balance_of "$ta" "$trader"' "$a_start"

  # ── settle through the AMM ──────────────────────────────────────────────
  local quote
  quote=$(invoke "$amm_pool" get_amount_out --token_in "$ta" --amount_in "$amount_in" | parse_i128)
  invoke "$auction" submit_order --trader "$trader" --pool "$amm_pool" \
    --token_in "$ta" --token_out "$tb" --amount_in "$amount_in" --min_out "$quote" \
    --deadline $(( $(date +%s) + 600 )) >/dev/null
  # A CL order whose direction contradicts its input could take other traders'
  # escrow, so it must not get in while one is waiting.
  expect_fail "batch_auction: inverted CL direction is rejected" \
    invoke "$auction" submit_order_cl --trader "$trader" --pool "$cl_pool" \
      --token_in "$ta" --token_out "$tb" --amount_in "$amount_in" --min_out 0 \
      --zero_for_one false --sqrt_price_limit 0 --deadline $(( $(date +%s) + 600 ))
  e2e_wait_until $(( $(date +%s) + window * 2 ))
  invoke "$auction" settle_batch >/dev/null
  assert_eq "batch_auction: the AMM order pays out its quote" \
    '@cmd:balance_of "$tb" "$trader"' $(( b_start + quote ))
  assert_eq "batch_auction: the AMM order spent its input" \
    '@cmd:balance_of "$ta" "$trader"' $(( a_start - amount_in ))

  # ── settle a partial fill through the CL pool ───────────────────────────
  # The pool starts at sqrt price 2^96; this limit is 0.01% below it.
  invoke "$auction" submit_order_cl --trader "$trader" --pool "$cl_pool" \
    --token_in "$ta" --token_out "$tb" --amount_in "$cl_amount_in" --min_out 1 \
    --zero_for_one true --sqrt_price_limit 79220239698012911159784595941 \
    --deadline $(( $(date +%s) + 600 )) >/dev/null
  e2e_wait_until $(( $(date +%s) + window * 2 ))
  invoke "$auction" settle_batch >/dev/null
  assert_gt "batch_auction: the CL order pays out" \
    '@cmd:balance_of "$tb" "$trader"' $(( b_start + quote ))
  assert_eq "batch_auction: no input is left in escrow" '@cmd:balance_of "$ta" "$auction"' "0"
  assert_between "batch_auction: the unfilled part of the CL order came back" \
    '@cmd:balance_of "$ta" "$trader"' \
    $(( a_start - amount_in - cl_amount_in + 1 )) $(( a_start - amount_in - 1 ))
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
  e2e_standalone run_batch_auction_flow
fi
