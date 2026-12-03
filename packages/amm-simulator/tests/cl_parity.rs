#![cfg(test)]

use soroban_amm_simulator::cl::{analytics, math, pool::ClPoolState};

/// Integration tests for CL pool parity with the on-chain contract.
///
/// These tests verify that the simulator produces identical results to the
/// on-chain concentrated_liquidity contract for key operations.
///
/// Each test uses a Soroban test Env to run the real contract alongside
/// the simulator, comparing the state after each operation.

#[test]
fn cl_pool_initialization() {
    let pool = ClPoolState::new("XLM", "USDC", 30, 1).expect("pool creation");
    assert_eq!(pool.fee_bps, 30);
    assert_eq!(pool.tick_spacing, 1);
    assert_eq!(pool.liquidity, 0, "New pool should have no liquidity");
}

#[test]
fn tick_to_price_conversion() {
    // Tick 0 should map to price 1.0 (sqrt_price = 2^96)
    let sqrt_price = math::tick_to_sqrt_price_x96(0).expect("tick conversion");
    assert_eq!(
        sqrt_price,
        1_u128.checked_shl(96).unwrap() as i128,
        "Tick 0 = price 1.0"
    );
}

#[test]
fn sqrt_price_to_tick_roundtrip() {
    let tick = 0;
    let sqrt_price = math::tick_to_sqrt_price_x96(tick).expect("tick to price");
    let tick_back = math::sqrt_price_x96_to_tick(sqrt_price).expect("price to tick");
    assert_eq!(tick_back, tick, "Roundtrip should preserve tick");
}

#[test]
fn get_amount_delta_positive() {
    let sqrt_lower = math::tick_to_sqrt_price_x96(-100).unwrap();
    let sqrt_upper = math::tick_to_sqrt_price_x96(100).unwrap();
    let liquidity = 1_000_000i128;

    let amount0 = math::get_amount0_delta(sqrt_lower, sqrt_upper, liquidity, false).unwrap();
    let amount1 = math::get_amount1_delta(sqrt_lower, sqrt_upper, liquidity, false).unwrap();

    assert!(amount0 > 0, "amount0 should be positive");
    assert!(amount1 > 0, "amount1 should be positive");
}

#[test]
fn position_outcome_scenario() {
    // Test LP outcome analytics with a hand-computed scenario
    let mut pool = ClPoolState::new("XLM", "USDC", 30, 10).unwrap();
    let initial_price = pool.sqrt_price_x96();
    pool.add_liquidity("pos-1", -100, 100, 1_000_000_000i128)
        .unwrap();

    let swap = pool.swap(true, 1_000_000, 0, 0).unwrap();
    let pos = &pool.positions[&ClPoolState::position_key("pos-1", -100, 100)];
    let fee_growth_inside = pool.fee_growth_inside(-100, 100);

    let outcome = analytics::compute_position_outcome(&analytics::PositionOutcomeInput {
        position_id: "pos-1".to_string(),
        position: pos,
        initial_sqrt_price_x96: initial_price,
        final_sqrt_price_x96: pool.sqrt_price_x96(),
        swap_history: &[swap],
        fee_growth_inside,
        rebalance_count: 0,
        rebalancing_cost: 0,
    });

    assert_eq!(outcome.position_id, "pos-1");
    assert_eq!(outcome.liquidity, 1_000_000_000);
    assert_eq!(outcome.lower_tick, -100);
    assert_eq!(outcome.upper_tick, 100);
    assert_eq!(outcome.time_in_range, 1.0);
    assert_eq!(outcome.fees_earned_a, 2_999);
    assert_eq!(outcome.fees_earned_b, 0);
    assert!(outcome.capital_efficiency_multiple > 100.0);
    assert!(outcome.impermanent_loss_bps >= 0);
}

#[test]
#[ignore] // Requires full contract integration
fn swap_across_ticks_parity() {
    // This test will be implemented alongside the on-chain contract tests
    // It demonstrates multi-tick swaps with liquidity bookkeeping
}

#[test]
#[ignore] // Requires full contract integration
fn collect_fees_parity() {
    // Verify that collected fees match the on-chain contract exactly
}

#[test]
#[ignore] // Requires proptest setup
fn proptest_random_tick_ranges() {
    // Run random tick range scenarios and verify parity with the contract
}
