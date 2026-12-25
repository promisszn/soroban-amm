//! Property tests: `simulate_batch` must predict `execute_batch` exactly for
//! random multi-op batches (#1647).
//!
//! Batches of 1 to 6 ops run against real AMM pools created through the real
//! factory, with random reserves, fees, protocol fees and LP rebates. They mix
//! swaps in both directions, proportional deposits and withdrawals the trader
//! can cover, optionally with one swap on a real concentrated-liquidity pool.
//! Unbalanced deposits and paused pools have their own tests in `src/lib.rs`.

use amm::AmmPoolClient;
use batch_router::{
    AddLiquidityOp, BatchOp, BatchOpResult, BatchRouter, BatchRouterClient, PoolType,
    RemoveLiquidityOp, SwapOp,
};
use concentrated_liquidity::{ConcentratedLiquidity, ConcentratedLiquidityClient};
use factory::{Factory, FactoryClient};
use proptest::{prelude::*, test_runner::RngSeed};
use soroban_sdk::{
    testutils::Address as _,
    token::{StellarAssetClient, TokenClient},
    Address, Env, Vec,
};

const BPS: i128 = 10_000;
/// Enough of every token for any generated batch.
const TRADER_FUNDS: i128 = 1_000_000_000_000;

#[derive(Debug, Clone)]
struct PoolCase {
    reserve_a: i128,
    reserve_b: i128,
    fee_bps: i128,
    /// Share of the fee, in basis points, that goes to the protocol / back to
    /// LPs. Scaled to the pool's fee, so every draw is a valid configuration.
    protocol_share_bps: i128,
    rebate_bps: i128,
}

/// One generated op. `pool` is taken modulo the number of pools, and sizes are
/// basis points of what the pool (or the trader) holds before the batch.
#[derive(Debug, Clone)]
enum OpCase {
    Swap {
        pool: usize,
        sell_a: bool,
        size_bps: i128,
    },
    Add {
        pool: usize,
        size_bps: i128,
    },
    Remove {
        pool: usize,
        size_bps: i128,
    },
}

fn pool_case() -> impl Strategy<Value = PoolCase> {
    (
        1_000_000i128..=1_000_000_000,
        1_000_000i128..=1_000_000_000,
        prop_oneof![Just(1i128), Just(5), Just(30), Just(100)],
        0i128..=BPS,
        0i128..=BPS,
    )
        .prop_map(
            |(reserve_a, reserve_b, fee_bps, protocol_share_bps, rebate_bps)| PoolCase {
                reserve_a,
                reserve_b,
                fee_bps,
                protocol_share_bps,
                rebate_bps,
            },
        )
}

fn op_case() -> impl Strategy<Value = OpCase> {
    prop_oneof![
        (0usize..2, any::<bool>(), 1i128..=2_000).prop_map(|(pool, sell_a, size_bps)| {
            OpCase::Swap {
                pool,
                sell_a,
                size_bps,
            }
        }),
        (0usize..2, 10i128..=2_000).prop_map(|(pool, size_bps)| OpCase::Add { pool, size_bps }),
        // Six withdrawals of at most 15% each never exceed what is owned.
        (0usize..2, 1i128..=1_500).prop_map(|(pool, size_bps)| OpCase::Remove { pool, size_bps }),
    ]
}

/// A pool with the balances the conservation check needs to watch.
struct Pool {
    addr: Address,
    token_a: Address,
    token_b: Address,
}

struct Harness {
    env: Env,
    factory: Address,
    router: Address,
    admin: Address,
    trader: Address,
    amm_pools: std::vec::Vec<Pool>,
}

impl Harness {
    fn new(cases: &[PoolCase]) -> Self {
        let env = Env::default();
        env.mock_all_auths_allowing_non_root_auth();
        env.budget().reset_unlimited();
        let admin = Address::generate(&env);
        let trader = Address::generate(&env);

        let factory = env.register_contract(None, Factory);
        FactoryClient::new(&env, &factory).initialize(
            &admin,
            &env.deployer().upload_contract_wasm(amm::WASM),
            &env.deployer().upload_contract_wasm(token::WASM),
        );
        let router = env.register_contract(None, BatchRouter);
        BatchRouterClient::new(&env, &router).initialize(&admin, &factory);

        let mut harness = Self {
            env,
            factory,
            router,
            admin,
            trader,
            amm_pools: std::vec::Vec::new(),
        };
        for case in cases {
            let pool = harness.add_amm_pool(case);
            harness.amm_pools.push(pool);
        }
        harness
    }

    fn client(&self) -> BatchRouterClient<'_> {
        BatchRouterClient::new(&self.env, &self.router)
    }

    fn new_token(&self) -> Address {
        let token = self
            .env
            .register_stellar_asset_contract_v2(self.admin.clone())
            .address();
        StellarAssetClient::new(&self.env, &token).mint(&self.trader, &TRADER_FUNDS);
        token
    }

    /// Create a pool and have the trader seed it, so the trader owns LP shares.
    fn add_amm_pool(&self, case: &PoolCase) -> Pool {
        let (token_a, token_b) = (self.new_token(), self.new_token());
        let factory = FactoryClient::new(&self.env, &self.factory);
        factory.create_pool(&self.admin, &token_a, &token_b, &2_i128, &None);
        let addr = factory.get_pool(&token_a, &token_b).unwrap();

        let pool = AmmPoolClient::new(&self.env, &addr);
        let pool_admin = pool.get_info().admin;
        pool.update_fee(&case.fee_bps);
        pool.set_protocol_fee(
            &pool_admin,
            &Address::generate(&self.env),
            &(case.fee_bps * case.protocol_share_bps / BPS),
        );
        pool.set_lp_rebate(&pool_admin, &case.rebate_bps);
        // The factory may have stored the pair the other way round.
        let info = pool.get_info();
        pool.add_liquidity(
            &self.trader,
            &case.reserve_a,
            &case.reserve_b,
            &0,
            &u64::MAX,
        );
        Pool {
            addr,
            token_a: info.token_a,
            token_b: info.token_b,
        }
    }

    /// A funded CL pool the factory recognises.
    fn add_cl_pool(&self) -> Pool {
        let (token_a, token_b) = (self.new_token(), self.new_token());
        let addr = self.env.register_contract(None, ConcentratedLiquidity);
        let cl = ConcentratedLiquidityClient::new(&self.env, &addr);
        cl.initialize(&self.admin, &token_a, &token_b, &30_i128, &0_i32, &10_i32);
        cl.mint_position(
            &self.trader,
            &-1_000_i32,
            &1_000_i32,
            &50_000_000_i128,
            &50_000_000_i128,
            &0_i128,
            &0_i128,
            &u64::MAX,
        );
        self.env.as_contract(&self.factory, || {
            let storage = self.env.storage();
            storage
                .persistent()
                .set(&factory::DataKey::ClPoolByIndex(0), &addr);
            storage
                .persistent()
                .set(&factory::DataKey::ClPoolRegistered(addr.clone()), &true);
            storage
                .instance()
                .set(&factory::DataKey::ClPoolCount, &1_u64);
        });
        Pool {
            addr,
            token_a,
            token_b,
        }
    }

    fn op(&self, case: &OpCase) -> BatchOp {
        let pick = |i: &usize| &self.amm_pools[i % self.amm_pools.len()];
        match case {
            OpCase::Swap {
                pool,
                sell_a,
                size_bps,
            } => {
                let pool = pick(pool);
                let info = AmmPoolClient::new(&self.env, &pool.addr).get_info();
                let (token_in, reserve) = if *sell_a {
                    (&pool.token_a, info.reserve_a)
                } else {
                    (&pool.token_b, info.reserve_b)
                };
                BatchOp::Swap(SwapOp {
                    pool: pool.addr.clone(),
                    token_in: token_in.clone(),
                    amount_in: reserve * size_bps / BPS,
                    min_out: 0,
                    pool_kind: PoolType::Amm,
                    zero_for_one: false,
                    sqrt_price_limit_x96: 0,
                })
            }
            OpCase::Add { pool, size_bps } => {
                let pool = pick(pool);
                let info = AmmPoolClient::new(&self.env, &pool.addr).get_info();
                BatchOp::AddLiquidity(AddLiquidityOp {
                    pool: pool.addr.clone(),
                    amount_a: info.reserve_a * size_bps / BPS,
                    amount_b: info.reserve_b * size_bps / BPS,
                    min_shares: 0,
                })
            }
            OpCase::Remove { pool, size_bps } => {
                let pool = pick(pool);
                let owned = AmmPoolClient::new(&self.env, &pool.addr).shares_of(&self.trader);
                BatchOp::RemoveLiquidity(RemoveLiquidityOp {
                    pool: pool.addr.clone(),
                    shares: owned * size_bps / BPS,
                    min_a: 0,
                    min_b: 0,
                })
            }
        }
    }

    fn balance(&self, token: &Address, who: &Address) -> i128 {
        TokenClient::new(&self.env, token).balance(who)
    }

    /// `(token_a, token_b)` balances of `who`.
    fn balances(&self, pool: &Pool, who: &Address) -> (i128, i128) {
        (
            self.balance(&pool.token_a, who),
            self.balance(&pool.token_b, who),
        )
    }

    /// Simulate, validate and execute `ops`, checking that all three agree and
    /// that tokens moved by exactly the reported amounts.
    fn check(&self, ops: &Vec<BatchOp>, cl_pool: Option<&Pool>) -> Result<(), TestCaseError> {
        let client = self.client();
        let deadline = self.env.ledger().timestamp() + 1_000;
        let pools: std::vec::Vec<&Pool> = self.amm_pools.iter().chain(cl_pool).collect();
        let snapshot = |who: &dyn Fn(&Pool) -> Address| -> std::vec::Vec<(i128, i128)> {
            pools.iter().map(|p| self.balances(p, &who(p))).collect()
        };
        let trader_before = snapshot(&|_| self.trader.clone());
        let pool_before = snapshot(&|p| p.addr.clone());

        let simulated = client.simulate_batch(ops);
        prop_assert_eq!(client.try_validate_batch(ops, &deadline), Ok(Ok(())));
        let executed = client.execute_batch(&self.trader, ops, &deadline);
        prop_assert_eq!(&simulated, &executed);
        prop_assert_eq!(executed.len(), ops.len());

        let trader_after = snapshot(&|_| self.trader.clone());
        let pool_after = snapshot(&|p| p.addr.clone());
        for (i, pool) in pools.iter().enumerate() {
            let trader = delta(trader_after[i], trader_before[i]);
            let in_pool = delta(pool_after[i], pool_before[i]);
            prop_assert_eq!(self.balances(pool, &self.router), (0, 0));

            // What swaps and withdrawals report is exact. A deposit reports
            // shares, so its cost is bounded by the amounts offered.
            let (mut most, mut least) = ((0i128, 0i128), (0i128, 0i128));
            for (op, result) in ops.iter().zip(executed.iter()) {
                match (op, result) {
                    (BatchOp::Swap(o), BatchOpResult::Swap(out)) if o.pool == pool.addr => {
                        prop_assert!(out > 0);
                        let moved = if o.token_in == pool.token_a {
                            (-o.amount_in, out)
                        } else {
                            (out, -o.amount_in)
                        };
                        most = sum(most, moved);
                        least = sum(least, moved);
                    }
                    (BatchOp::AddLiquidity(o), BatchOpResult::AddLiquidity(shares))
                        if o.pool == pool.addr =>
                    {
                        prop_assert!(shares > 0);
                        least = sum(least, (-o.amount_a, -o.amount_b));
                    }
                    (BatchOp::RemoveLiquidity(o), BatchOpResult::RemoveLiquidity(a, b))
                        if o.pool == pool.addr =>
                    {
                        most = sum(most, (a, b));
                        least = sum(least, (a, b));
                    }
                    (BatchOp::Swap(_), BatchOpResult::Swap(_))
                    | (BatchOp::AddLiquidity(_), BatchOpResult::AddLiquidity(_))
                    | (BatchOp::RemoveLiquidity(_), BatchOpResult::RemoveLiquidity(..)) => {}
                    (op, result) => {
                        return Err(TestCaseError::fail(format!("{op:?} returned {result:?}")))
                    }
                }
            }
            prop_assert!(least.0 <= trader.0 && trader.0 <= most.0);
            prop_assert!(least.1 <= trader.1 && trader.1 <= most.1);
            // Nothing is created or lost between the trader and the pool.
            prop_assert_eq!(sum(trader, in_pool), (0, 0));
        }

        // The AMM's own accounting still matches the tokens it holds.
        for pool in &self.amm_pools {
            let info = AmmPoolClient::new(&self.env, &pool.addr).get_info();
            let held = self.balances(pool, &pool.addr);
            prop_assert!(info.reserve_a <= held.0 && info.reserve_b <= held.1);
        }
        Ok(())
    }
}

fn delta(after: (i128, i128), before: (i128, i128)) -> (i128, i128) {
    (after.0 - before.0, after.1 - before.1)
}

fn sum(x: (i128, i128), y: (i128, i128)) -> (i128, i128) {
    (x.0 + y.0, x.1 + y.1)
}

fn deterministic_config(seed: u64) -> ProptestConfig {
    ProptestConfig {
        cases: 64,
        failure_persistence: None,
        rng_seed: RngSeed::Fixed(seed),
        ..ProptestConfig::default()
    }
}

proptest! {
    #![proptest_config(deterministic_config(0x4241_5443_4852_0001))]
    #[test]
    fn prop_amm_batches_simulate_like_they_execute(
        pools in prop::collection::vec(pool_case(), 1..=2),
        cases in prop::collection::vec(op_case(), 1..=6),
    ) {
        let h = Harness::new(&pools);
        let mut ops = Vec::new(&h.env);
        for case in &cases {
            ops.push_back(h.op(case));
        }
        h.check(&ops, None)?;
    }
}

proptest! {
    #![proptest_config(deterministic_config(0x4241_5443_4852_0002))]
    #[test]
    fn prop_batches_with_a_cl_swap_simulate_like_they_execute(
        pools in prop::collection::vec(pool_case(), 1..=2),
        cases in prop::collection::vec(op_case(), 0..=5),
        cl_position in 0usize..=5,
        cl_amount_in in 1_000i128..=1_000_000,
        cl_sell_a in any::<bool>(),
    ) {
        let h = Harness::new(&pools);
        let cl_pool = h.add_cl_pool();
        let mut ops = Vec::new(&h.env);
        for case in &cases {
            ops.push_back(h.op(case));
        }
        let token_in = if cl_sell_a { &cl_pool.token_a } else { &cl_pool.token_b };
        ops.insert(
            cl_position.min(cases.len()) as u32,
            BatchOp::Swap(SwapOp {
                pool: cl_pool.addr.clone(),
                token_in: token_in.clone(),
                amount_in: cl_amount_in,
                min_out: 0,
                pool_kind: PoolType::Cl,
                zero_for_one: cl_sell_a,
                sqrt_price_limit_x96: 0,
            }),
        );
        h.check(&ops, Some(&cl_pool))?;
    }
}
