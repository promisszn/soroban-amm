//! LP outcome analytics for concentrated liquidity positions.
//!
//! Computes metrics that matter to liquidity providers:
//! - Time in range: fraction of simulated period earning fees
//! - Fees earned: total fees collected by the position
//! - Impermanent loss: difference vs. holding both tokens
//! - Capital efficiency: fees per unit capital vs. V2 equivalent
//! - Rebalancing analysis: costs and benefits of moving ranges

use super::math::{self, get_amount0_delta, get_amount1_delta, tick_to_sqrt_price_x96};
use super::pool::{ClPoolState, Position, FEE_GROWTH_SCALE};
use super::swap::ClSwapResult;
use super::swap_math;
use serde::{Deserialize, Serialize};

/// Metrics for a single LP position over a simulation period.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PositionOutcome {
    /// Position ID (owner + lower + upper tick)
    pub position_id: String,

    /// Liquidity provided
    pub liquidity: i128,

    /// Lower tick of the position
    pub lower_tick: i32,

    /// Upper tick of the position
    pub upper_tick: i32,

    /// Fraction of the simulation period the position was in range [0.0, 1.0]
    pub time_in_range: f64,

    /// Total fees earned in token A
    pub fees_earned_a: i128,

    /// Total fees earned in token B
    pub fees_earned_b: i128,

    /// Impermanent loss vs. holding both tokens (bps)
    /// Positive = loss, negative = gain
    pub impermanent_loss_bps: i32,

    /// Capital efficiency vs. equivalent V2 position (%)
    /// How many times more capital-efficient is this vs. V2
    pub capital_efficiency_multiple: f64,

    /// Number of times the position was rebalanced (moved to a new tick range)
    pub rebalance_count: u32,

    /// Total fees paid for rebalancing operations
    pub rebalancing_cost: i128,

    /// Net profit: fees earned - rebalancing cost - impermanent loss
    pub net_profit: i128,
}

/// Aggregate statistics across all positions in a pool during simulation.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PoolOutcome {
    /// Pool ID
    pub pool_id: String,

    /// Number of positions tracked
    pub position_count: usize,

    /// Average time in range across all positions
    pub avg_time_in_range: f64,

    /// Total fees earned by all LPs
    pub total_fees_earned_a: i128,
    pub total_fees_earned_b: i128,

    /// Average capital efficiency
    pub avg_capital_efficiency: f64,

    /// Outcomes for each position
    pub positions: Vec<PositionOutcome>,
}

/// Configuration for rebalancing strategy.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct RebalanceStrategy {
    /// How far from center can the LP move before rebalancing? (in basis points of current price)
    /// E.g., 500 = 5% move triggers rebalance
    pub price_drift_threshold_bps: i32,

    /// New range width after rebalancing (in ticks)
    pub new_range_width: i32,

    /// Cost per rebalance (gas, slippage, etc.) in the pool's native fee tier
    pub cost_per_rebalance: i128,
}

/// Inputs required to compute LP outcome analytics for a position.
#[derive(Clone, Debug)]
pub struct PositionOutcomeInput<'a> {
    /// Position identifier (e.g. `owner:lower:upper`)
    pub position_id: String,
    /// Position state (liquidity, tick bounds, fee-growth snapshots, tokens owed)
    pub position: &'a Position,
    /// Pool sqrt price (Q64.96) at the start of the observation period
    pub initial_sqrt_price_x96: i128,
    /// Pool sqrt price (Q64.96) at the end of the observation period
    pub final_sqrt_price_x96: i128,
    /// Ordered swap results observed during the period
    pub swap_history: &'a [ClSwapResult],
    /// Current `(fee_growth_inside_a, fee_growth_inside_b)` for `[lower_tick, upper_tick)`
    pub fee_growth_inside: (i128, i128),
    /// Number of rebalances performed on this position during the period
    pub rebalance_count: u32,
    /// Total cost paid for rebalancing operations (in token B units)
    pub rebalancing_cost: i128,
}

fn position_amounts_at_price(
    lower_tick: i32,
    upper_tick: i32,
    liquidity: i128,
    sqrt_price_x96: i128,
) -> (i128, i128) {
    if liquidity <= 0 || sqrt_price_x96 <= 0 {
        return (0, 0);
    }
    let sqrt_lower = match tick_to_sqrt_price_x96(lower_tick) {
        Ok(p) => p,
        Err(_) => return (0, 0),
    };
    let sqrt_upper = match tick_to_sqrt_price_x96(upper_tick) {
        Ok(p) => p,
        Err(_) => return (0, 0),
    };

    if sqrt_price_x96 <= sqrt_lower {
        let amount0 = get_amount0_delta(sqrt_lower, sqrt_upper, liquidity, false).unwrap_or(0);
        (amount0, 0)
    } else if sqrt_price_x96 >= sqrt_upper {
        let amount1 = get_amount1_delta(sqrt_lower, sqrt_upper, liquidity, false).unwrap_or(0);
        (0, amount1)
    } else {
        let amount0 = get_amount0_delta(sqrt_price_x96, sqrt_upper, liquidity, false).unwrap_or(0);
        let amount1 = get_amount1_delta(sqrt_lower, sqrt_price_x96, liquidity, false).unwrap_or(0);
        (amount0, amount1)
    }
}

fn sqrt_price_to_spot(sqrt_price_x96: i128) -> f64 {
    let sp = sqrt_price_x96 as f64 / ((1_u128 << 96) as f64);
    sp * sp
}

/// Compute outcomes for a position over a simulated trade sequence.
pub fn compute_position_outcome(input: &PositionOutcomeInput<'_>) -> PositionOutcome {
    let pos = input.position;
    let lower_tick = pos.lower_tick;
    let upper_tick = pos.upper_tick;
    let liquidity = pos.liquidity;

    // 1. Time in range: fraction of observations where current_tick is in [lower_tick, upper_tick).
    let time_in_range = if input.swap_history.is_empty() {
        let initial_tick = math::sqrt_price_x96_to_tick(input.initial_sqrt_price_x96).unwrap_or(0);
        if initial_tick >= lower_tick && initial_tick < upper_tick {
            1.0
        } else {
            0.0
        }
    } else {
        let in_range_count = input
            .swap_history
            .iter()
            .filter(|s| s.current_tick >= lower_tick && s.current_tick < upper_tick)
            .count();
        in_range_count as f64 / input.swap_history.len() as f64
    };

    // 2. Fees earned in token A and token B using fee-growth snapshots + settled tokens_owed.
    let delta_a = (input.fee_growth_inside.0 - pos.fee_growth_inside_a_snapshot).max(0);
    let delta_b = (input.fee_growth_inside.1 - pos.fee_growth_inside_b_snapshot).max(0);
    let pending_a = if liquidity > 0 && delta_a > 0 {
        swap_math::mul_div(liquidity as u128, delta_a as u128, FEE_GROWTH_SCALE as u128)
            .unwrap_or(0) as i128
    } else {
        0
    };
    let pending_b = if liquidity > 0 && delta_b > 0 {
        swap_math::mul_div(liquidity as u128, delta_b as u128, FEE_GROWTH_SCALE as u128)
            .unwrap_or(0) as i128
    } else {
        0
    };
    let fees_earned_a = pos.tokens_owed_a + pending_a;
    let fees_earned_b = pos.tokens_owed_b + pending_b;

    // 3. Impermanent loss vs. holding initial tokens at final price (in bps).
    let (x0, y0) = position_amounts_at_price(
        lower_tick,
        upper_tick,
        liquidity,
        input.initial_sqrt_price_x96,
    );
    let (x1, y1) = position_amounts_at_price(
        lower_tick,
        upper_tick,
        liquidity,
        input.final_sqrt_price_x96,
    );
    let p1 = sqrt_price_to_spot(input.final_sqrt_price_x96);
    let v_hold = x0 as f64 * p1 + y0 as f64;
    let v_lp = x1 as f64 * p1 + y1 as f64;
    let impermanent_loss_bps = if v_hold > 0.0 {
        (((v_hold - v_lp) / v_hold) * 10_000.0).round() as i32
    } else {
        0
    };

    // 4. Capital efficiency compared with an equivalent full-range V2 position.
    let p0 = sqrt_price_to_spot(input.initial_sqrt_price_x96);
    let sqrt_p0 = input.initial_sqrt_price_x96 as f64 / ((1_u128 << 96) as f64);
    let v_cl_initial = x0 as f64 * p0 + y0 as f64;
    let v_v2_initial = 2.0 * (liquidity as f64) * sqrt_p0;
    let capital_efficiency_multiple = if v_cl_initial > 0.0 && liquidity > 0 {
        v_v2_initial / v_cl_initial
    } else {
        1.0
    };

    // 5. Net profit in token B terms: fees earned - rebalancing cost - impermanent loss.
    let fees_value_b = (fees_earned_a as f64 * p1 + fees_earned_b as f64).round() as i128;
    let il_value_b = (v_hold - v_lp).round() as i128;
    let net_profit = fees_value_b - input.rebalancing_cost - il_value_b;

    PositionOutcome {
        position_id: input.position_id.clone(),
        liquidity,
        lower_tick,
        upper_tick,
        time_in_range,
        fees_earned_a,
        fees_earned_b,
        impermanent_loss_bps,
        capital_efficiency_multiple,
        rebalance_count: input.rebalance_count,
        rebalancing_cost: input.rebalancing_cost,
        net_profit,
    }
}

/// Aggregate LP outcomes across all positions in a [`ClPoolState`].
pub fn compute_pool_outcome(
    pool_id: String,
    pool: &ClPoolState,
    initial_sqrt_price_x96: i128,
    swap_history: &[ClSwapResult],
) -> PoolOutcome {
    let mut positions = Vec::with_capacity(pool.positions.len());
    let mut sum_time_in_range = 0.0;
    let mut total_fees_earned_a = 0_i128;
    let mut total_fees_earned_b = 0_i128;
    let mut sum_capital_efficiency = 0.0;

    for (pos_id, pos) in &pool.positions {
        let fee_growth_inside = pool.fee_growth_inside(pos.lower_tick, pos.upper_tick);
        let outcome = compute_position_outcome(&PositionOutcomeInput {
            position_id: pos_id.clone(),
            position: pos,
            initial_sqrt_price_x96,
            final_sqrt_price_x96: pool.sqrt_price_x96(),
            swap_history,
            fee_growth_inside,
            rebalance_count: 0,
            rebalancing_cost: 0,
        });
        sum_time_in_range += outcome.time_in_range;
        total_fees_earned_a += outcome.fees_earned_a;
        total_fees_earned_b += outcome.fees_earned_b;
        sum_capital_efficiency += outcome.capital_efficiency_multiple;
        positions.push(outcome);
    }

    let position_count = positions.len();
    let (avg_time_in_range, avg_capital_efficiency) = if position_count > 0 {
        (
            sum_time_in_range / position_count as f64,
            sum_capital_efficiency / position_count as f64,
        )
    } else {
        (0.0, 0.0)
    };

    PoolOutcome {
        pool_id,
        position_count,
        avg_time_in_range,
        total_fees_earned_a,
        total_fees_earned_b,
        avg_capital_efficiency,
        positions,
    }
}

/// Compare LP outcomes for a V2 pool vs. a CL pool with the same capital.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ComparisonResult {
    /// V2 outcome
    pub v2_pool_outcome: PoolOutcome,

    /// CL pool outcome
    pub cl_pool_outcome: PoolOutcome,

    /// Advantage (%) of CL over V2: (CL fees - V2 fees) / V2 fees * 100
    pub cl_advantage_pct: f64,

    /// Whether CL outperformed V2
    pub cl_outperformed: bool,
}

/// Compare a V2 pool outcome against a CL pool outcome.
pub fn compare_v2_vs_cl(
    v2_pool_outcome: PoolOutcome,
    cl_pool_outcome: PoolOutcome,
) -> ComparisonResult {
    let v2_fees =
        (v2_pool_outcome.total_fees_earned_a + v2_pool_outcome.total_fees_earned_b) as f64;
    let cl_fees =
        (cl_pool_outcome.total_fees_earned_a + cl_pool_outcome.total_fees_earned_b) as f64;

    let cl_advantage_pct = if v2_fees > 0.0 {
        ((cl_fees - v2_fees) / v2_fees) * 100.0
    } else if cl_fees > 0.0 {
        100.0
    } else {
        0.0
    };
    let cl_outperformed = cl_fees > v2_fees;

    ComparisonResult {
        v2_pool_outcome,
        cl_pool_outcome,
        cl_advantage_pct,
        cl_outperformed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cl::pool::ClPoolState;

    #[test]
    fn position_in_range_entire_period() {
        let mut pool = ClPoolState::new("A", "B", 30, 10).unwrap();
        let initial_price = pool.sqrt_price_x96();
        pool.add_liquidity("lp", -1_000, 1_000, 10_000_000_000)
            .unwrap();

        let s1 = pool.swap(true, 10_000_000, 0, 0).unwrap();
        let s2 = pool.swap(false, 5_000_000, 0, 0).unwrap();
        assert!(s1.ticks_crossed.is_empty());
        assert!(s2.ticks_crossed.is_empty());

        let pos = &pool.positions[&ClPoolState::position_key("lp", -1_000, 1_000)];
        let fg_inside = pool.fee_growth_inside(-1_000, 1_000);
        let outcome = compute_position_outcome(&PositionOutcomeInput {
            position_id: "lp:-1000:1000".to_string(),
            position: pos,
            initial_sqrt_price_x96: initial_price,
            final_sqrt_price_x96: pool.sqrt_price_x96(),
            swap_history: &[s1.clone(), s2.clone()],
            fee_growth_inside: fg_inside,
            rebalance_count: 0,
            rebalancing_cost: 0,
        });

        assert_eq!(outcome.time_in_range, 1.0);
        let (expected_a, expected_b) = pool.position_fees("lp", -1_000, 1_000).unwrap();
        assert_eq!(outcome.fees_earned_a, expected_a);
        assert_eq!(outcome.fees_earned_b, expected_b);
        assert!(outcome.fees_earned_a > 0);
        assert!(outcome.fees_earned_b > 0);
        assert!(outcome.capital_efficiency_multiple > 10.0);
        assert!(outcome.impermanent_loss_bps >= 0);
    }

    #[test]
    fn position_out_of_range_entire_period() {
        let mut pool = ClPoolState::new("A", "B", 30, 10).unwrap();
        let initial_price = pool.sqrt_price_x96();
        pool.add_liquidity("active", -1_000, 1_000, 10_000_000_000)
            .unwrap();
        pool.add_liquidity("idle", 2_000, 4_000, 5_000_000_000)
            .unwrap();

        let s1 = pool.swap(true, 10_000_000, 0, 0).unwrap();
        let s2 = pool.swap(true, 10_000_000, 0, 0).unwrap();

        let pos = &pool.positions[&ClPoolState::position_key("idle", 2_000, 4_000)];
        let fg_inside = pool.fee_growth_inside(2_000, 4_000);
        let outcome = compute_position_outcome(&PositionOutcomeInput {
            position_id: "idle:2000:4000".to_string(),
            position: pos,
            initial_sqrt_price_x96: initial_price,
            final_sqrt_price_x96: pool.sqrt_price_x96(),
            swap_history: &[s1, s2],
            fee_growth_inside: fg_inside,
            rebalance_count: 0,
            rebalancing_cost: 0,
        });

        assert_eq!(outcome.time_in_range, 0.0);
        assert_eq!(outcome.fees_earned_a, 0);
        assert_eq!(outcome.fees_earned_b, 0);
        assert_eq!(outcome.impermanent_loss_bps, 0);
    }

    #[test]
    fn position_crossing_into_and_out_of_range() {
        let mut pool = ClPoolState::new("A", "B", 30, 10).unwrap();
        let initial_price = pool.sqrt_price_x96();
        pool.add_liquidity("wide", -2_000, 2_000, 10_000_000_000)
            .unwrap();
        pool.add_liquidity("narrow", -100, 100, 50_000_000_000)
            .unwrap();

        // Swap 1 stays in range [-100, 100)
        let s1 = pool.swap(true, 1_000_000, 0, 0).unwrap();
        assert!(s1.current_tick >= -100 && s1.current_tick < 100);
        // Swap 2 pushes price below -100 (out of range)
        let s2 = pool.swap(true, 500_000_000, 0, 0).unwrap();
        assert!(s2.current_tick < -100);
        // Swap 3 pushes price back into [-100, 100)
        let s3 = pool.swap(false, 450_000_000, 0, 0).unwrap();
        // Swap 4 pushes price above 100 (out of range)
        let s4 = pool.swap(false, 500_000_000, 0, 0).unwrap();
        assert!(s4.current_tick >= 100);

        let swaps = [s1, s2, s3, s4];
        let expected_in_range = swaps
            .iter()
            .filter(|s| s.current_tick >= -100 && s.current_tick < 100)
            .count() as f64
            / swaps.len() as f64;

        let pos = &pool.positions[&ClPoolState::position_key("narrow", -100, 100)];
        let fg_inside = pool.fee_growth_inside(-100, 100);
        let outcome = compute_position_outcome(&PositionOutcomeInput {
            position_id: "narrow:-100:100".to_string(),
            position: pos,
            initial_sqrt_price_x96: initial_price,
            final_sqrt_price_x96: pool.sqrt_price_x96(),
            swap_history: &swaps,
            fee_growth_inside: fg_inside,
            rebalance_count: 0,
            rebalancing_cost: 0,
        });

        assert!((outcome.time_in_range - expected_in_range).abs() < 1e-12);
        assert!(outcome.time_in_range > 0.0 && outcome.time_in_range < 1.0);
        assert!(outcome.fees_earned_a > 0);
        assert!(outcome.fees_earned_b > 0);
    }

    #[test]
    fn position_undergoing_rebalance_and_pool_comparison() {
        let mut pool = ClPoolState::new("A", "B", 30, 10).unwrap();
        let initial_price = pool.sqrt_price_x96();
        pool.add_liquidity("lp", -100, 100, 50_000_000_000).unwrap();
        pool.add_liquidity("backstop", -2_000, 2_000, 10_000_000_000)
            .unwrap();

        let s1 = pool.swap(true, 500_000_000, 0, 0).unwrap();
        let (collected_a, collected_b) = pool.collect_fees("lp", -100, 100).unwrap();
        assert!(collected_a > 0);

        // Simulate rebalancing: remove old position, add new range around current tick
        pool.remove_liquidity("lp", -100, 100, 50_000_000_000)
            .unwrap();
        let center = (pool.current_tick() / 10) * 10;
        pool.add_liquidity("lp", center - 100, center + 100, 50_000_000_000)
            .unwrap();
        let s2 = pool.swap(false, 100_000_000, 0, 0).unwrap();

        let pos = &pool.positions[&ClPoolState::position_key("lp", center - 100, center + 100)];
        let fg_inside = pool.fee_growth_inside(center - 100, center + 100);
        let outcome = compute_position_outcome(&PositionOutcomeInput {
            position_id: "lp:rebalanced".to_string(),
            position: pos,
            initial_sqrt_price_x96: initial_price,
            final_sqrt_price_x96: pool.sqrt_price_x96(),
            swap_history: &[s1.clone(), s2.clone()],
            fee_growth_inside: fg_inside,
            rebalance_count: 1,
            rebalancing_cost: 5_000,
        });

        assert_eq!(outcome.rebalance_count, 1);
        assert_eq!(outcome.rebalancing_cost, 5_000);
        assert!(outcome.fees_earned_b > 0);
        assert!(outcome.impermanent_loss_bps > 0);
        let fees_value_b = (outcome.fees_earned_a as f64
            * sqrt_price_to_spot(pool.sqrt_price_x96())
            + outcome.fees_earned_b as f64)
            .round() as i128;
        assert!(outcome.net_profit < fees_value_b - 5_000);

        let cl_pool_outcome =
            compute_pool_outcome("cl-1".to_string(), &pool, initial_price, &[s1, s2]);
        assert_eq!(cl_pool_outcome.position_count, 3);
        assert!(cl_pool_outcome.total_fees_earned_b > 0);
        assert!(cl_pool_outcome.avg_capital_efficiency > 1.0);

        let mut v2_pool_outcome = cl_pool_outcome.clone();
        v2_pool_outcome.pool_id = "v2-1".to_string();
        v2_pool_outcome.total_fees_earned_a /= 2;
        v2_pool_outcome.total_fees_earned_b /= 2;

        let cmp = compare_v2_vs_cl(v2_pool_outcome, cl_pool_outcome);
        assert!(cmp.cl_outperformed);
        assert!(cmp.cl_advantage_pct > 0.0);
        assert!(collected_b >= 0);
    }
}
