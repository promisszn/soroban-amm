//! Regression tests that every privileged and staker `Staking` entrypoint
//! demands the right signature (#1651).
//!
//! `mock_all_auths` is only used to build fixtures, never around the call under
//! test. Each entrypoint is invoked with (a) no authorization, (b) only a
//! stranger's authorization, and (c) only the expected signer's authorization,
//! so deleting a `require_auth()` makes at least one case fail. Entrypoints that
//! take an `admin` argument also refuse a stranger who signs for themselves.

use soroban_sdk::{
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    vec, Address, Bytes, Env, IntoVal, Symbol, Val, Vec,
};
use staking::{Staking, StakingClient, StakingError};

const DAY: u64 = 24 * 60 * 60;
/// Longer than the contract's minimum lock, shorter than its maximum.
const LOCK: u64 = 30 * DAY;

const WASM_PATH: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../target/wasm32v1-none/release/staking.wasm"
);

struct Fixture {
    env: Env,
    addr: Address,
    admin: Address,
    staker: Address,
    lp_token: Address,
    reward_token: Address,
}

impl Fixture {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        env.budget().reset_unlimited();
        env.ledger().set_timestamp(DAY);

        let admin = Address::generate(&env);
        let staker = Address::generate(&env);
        let sac = || {
            env.register_stellar_asset_contract_v2(admin.clone())
                .address()
        };
        let (lp_token, reward_token) = (sac(), sac());
        StellarAssetClient::new(&env, &lp_token).mint(&staker, &10_000);
        StellarAssetClient::new(&env, &reward_token).mint(&admin, &10_000);

        let addr = env.register_contract(None, Staking);
        StakingClient::new(&env, &addr).initialize(&lp_token, &reward_token, &admin);
        Self {
            env,
            addr,
            admin,
            staker,
            lp_token,
            reward_token,
        }
    }

    /// `Fixture::new` with 1_000 LP staked and rewards distributed to it.
    fn with_stake() -> Self {
        let f = Self::new();
        f.client().stake(&f.staker, &1_000);
        f.client().add_rewards(&f.admin, &5_000);
        f.client().update_rewards(&f.admin, &1_000);
        f
    }

    fn client(&self) -> StakingClient<'_> {
        StakingClient::new(&self.env, &self.addr)
    }

    fn try_call(
        &self,
        fn_name: &str,
        args: &Vec<Val>,
    ) -> Result<(), Result<soroban_sdk::Error, soroban_sdk::InvokeError>> {
        self.env
            .try_invoke_contract::<Val, soroban_sdk::Error>(
                &self.addr,
                &Symbol::new(&self.env, fn_name),
                args.clone(),
            )
            .map(|_| ())
    }

    /// The call must die in `require_auth`: it aborts, rather than returning
    /// one of the contract's own errors, and the host reports the auth failure.
    fn assert_auth_failure(&self, fn_name: &str, args: &Vec<Val>, context: &str) {
        let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.env.invoke_contract::<Val>(
                &self.addr,
                &Symbol::new(&self.env, fn_name),
                args.clone(),
            );
        }));
        let err = caught.expect_err(&format!("{fn_name} should fail under {context}"));
        let msg = err
            .downcast_ref::<String>()
            .cloned()
            .or_else(|| err.downcast_ref::<&str>().map(|s| s.to_string()))
            .unwrap_or_default();
        assert!(
            msg.contains("Error(Auth, InvalidAction)"),
            "{fn_name} under {context}: expected Error(Auth, InvalidAction), got: {msg}"
        );
    }

    /// No authorizations and a stranger's alone must fail with an auth error;
    /// `signer`'s alone must succeed.
    fn check_with<A: IntoVal<Env, Vec<Val>>>(
        &self,
        signer: &Address,
        fn_name: &'static str,
        args: A,
        sub_invokes: &[MockAuthInvoke],
    ) {
        let args: Vec<Val> = args.into_val(&self.env);
        let invoke = MockAuthInvoke {
            contract: &self.addr,
            fn_name,
            args: args.clone(),
            sub_invokes,
        };

        self.env.set_auths(&[]);
        self.assert_auth_failure(fn_name, &args, "no authorizations");

        let stranger = Address::generate(&self.env);
        self.env.mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &invoke,
        }]);
        self.assert_auth_failure(fn_name, &args, "a stranger's authorization");

        self.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &invoke,
        }]);
        assert_eq!(
            self.try_call(fn_name, &args),
            Ok(()),
            "{fn_name} should succeed with the expected signer"
        );
    }

    fn check<A: IntoVal<Env, Vec<Val>>>(&self, signer: &Address, fn_name: &'static str, args: A) {
        self.check_with(signer, fn_name, args, &[]);
    }

    /// `check_with` for a call that also pulls `amount` of `token` from `signer`.
    fn check_pulling<A: IntoVal<Env, Vec<Val>>>(
        &self,
        signer: &Address,
        fn_name: &'static str,
        args: A,
        token: &Address,
        amount: i128,
    ) {
        let transfer = MockAuthInvoke {
            contract: token,
            fn_name: "transfer",
            args: (signer, &self.addr, amount).into_val(&self.env),
            sub_invokes: &[],
        };
        self.check_with(signer, fn_name, args, &[transfer]);
    }

    /// A stranger who passes their own address and signs for it is refused with
    /// a contract error, not an auth error.
    fn assert_signed_stranger_refused(
        &self,
        fn_name: &'static str,
        args: impl Fn(&Address) -> Vec<Val>,
        expected: StakingError,
    ) {
        let stranger = Address::generate(&self.env);
        let args = args(&stranger);
        self.env.mock_auths(&[MockAuth {
            address: &stranger,
            invoke: &MockAuthInvoke {
                contract: &self.addr,
                fn_name,
                args: args.clone(),
                sub_invokes: &[],
            },
        }]);
        assert_eq!(
            self.try_call(fn_name, &args),
            Err(Ok(expected.into())),
            "{fn_name} called by a signed stranger"
        );
    }

    /// `check` plus the signed-stranger case for `fn(admin, ..rest)`.
    fn check_admin(&self, fn_name: &'static str, rest: Vec<Val>) {
        self.assert_signed_stranger_refused(
            fn_name,
            |stranger| self.prepend(stranger, &rest),
            StakingError::Unauthorized,
        );
        self.check(&self.admin, fn_name, self.prepend(&self.admin, &rest));
    }

    fn prepend(&self, first: &Address, rest: &Vec<Val>) -> Vec<Val> {
        let mut args: Vec<Val> = vec![&self.env, first.into_val(&self.env)];
        args.append(rest);
        args
    }
}

// ── Admin entrypoints ────────────────────────────────────────────────────────

#[test]
fn test_pause_requires_admin_auth() {
    let f = Fixture::new();
    f.check_admin("pause", vec![&f.env]);
    assert!(f.client().is_paused());
}

#[test]
fn test_unpause_requires_admin_auth() {
    let f = Fixture::new();
    f.client().pause(&f.admin);
    f.check_admin("unpause", vec![&f.env]);
    assert!(!f.client().is_paused());
}

#[test]
fn test_propose_admin_requires_admin_auth() {
    let f = Fixture::new();
    let nominee = Address::generate(&f.env);
    f.check_admin("propose_admin", (nominee.clone(),).into_val(&f.env));
    assert_eq!(f.client().get_pending_admin(), Some(nominee));
}

#[test]
fn test_accept_admin_requires_nominee_auth() {
    let f = Fixture::new();
    let nominee = Address::generate(&f.env);
    f.client().propose_admin(&f.admin, &nominee);
    f.assert_signed_stranger_refused(
        "accept_admin",
        |stranger| (stranger,).into_val(&f.env),
        StakingError::WrongAdmin,
    );
    f.check(&nominee, "accept_admin", (nominee.clone(),));
    assert_eq!(f.client().get_admin(), nominee);
}

#[test]
fn test_set_emergency_mode_requires_admin_auth() {
    let f = Fixture::new();
    f.check_admin("set_emergency_mode", (true,).into_val(&f.env));
    assert!(f.client().is_emergency_mode());
}

#[test]
fn test_set_max_reward_pool_balance_requires_admin_auth() {
    let f = Fixture::new();
    f.check_admin(
        "set_max_reward_pool_balance",
        (1_000_000_i128,).into_val(&f.env),
    );
}

#[test]
fn test_add_rewards_requires_admin_auth() {
    let f = Fixture::new();
    let amount = 1_000_i128;
    f.assert_signed_stranger_refused(
        "add_rewards",
        |stranger| (stranger, amount).into_val(&f.env),
        StakingError::Unauthorized,
    );
    f.check_pulling(
        &f.admin,
        "add_rewards",
        (&f.admin, amount),
        &f.reward_token,
        amount,
    );
}

#[test]
fn test_update_rewards_requires_admin_auth() {
    let f = Fixture::with_stake();
    f.check_admin("update_rewards", (1_000_i128,).into_val(&f.env));
}

#[test]
fn test_reconcile_reward_accounting_requires_admin_auth() {
    let f = Fixture::with_stake();
    f.check_admin(
        "reconcile_reward_accounting",
        (0_u32, 10_u32, true).into_val(&f.env),
    );
}

#[test]
fn test_upgrade_requires_admin_auth() {
    let f = Fixture::new();
    let wasm = std::fs::read(WASM_PATH)
        .unwrap_or_else(|_| panic!("{WASM_PATH} missing; run `make build` first"));
    let hash = f
        .env
        .deployer()
        .upload_contract_wasm(Bytes::from_slice(&f.env, &wasm));
    f.check_admin("upgrade", (hash,).into_val(&f.env));
}

// ── Staker entrypoints ───────────────────────────────────────────────────────

#[test]
fn test_stake_requires_staker_auth() {
    let f = Fixture::new();
    f.check_pulling(&f.staker, "stake", (&f.staker, 100_i128), &f.lp_token, 100);
    assert_eq!(f.client().get_staker_info(&f.staker).staked_amount, 100);
}

#[test]
fn test_stake_locked_and_lock_require_staker_auth() {
    for fn_name in ["stake_locked", "lock"] {
        let f = Fixture::new();
        f.check_pulling(
            &f.staker,
            fn_name,
            (&f.staker, 100_i128, LOCK),
            &f.lp_token,
            100,
        );
        assert_eq!(f.client().get_staker_info(&f.staker).staked_amount, 100);
    }
}

#[test]
fn test_extend_lock_requires_staker_auth() {
    let f = Fixture::new();
    f.client().stake_locked(&f.staker, &1_000, &LOCK);
    f.check(&f.staker, "extend_lock", (&f.staker, 2 * LOCK));
}

#[test]
fn test_claim_requires_staker_auth() {
    let f = Fixture::with_stake();
    assert!(f.client().pending_rewards(&f.staker) > 0);
    f.check(&f.staker, "claim", (&f.staker,));
    assert_eq!(f.client().pending_rewards(&f.staker), 0);
}

#[test]
fn test_unstake_requires_staker_auth() {
    let f = Fixture::with_stake();
    f.check(&f.staker, "unstake", (&f.staker, 400_i128));
    assert_eq!(f.client().get_staker_info(&f.staker).staked_amount, 600);
}

#[test]
fn test_unlock_requires_staker_auth() {
    let f = Fixture::new();
    f.client().lock(&f.staker, &1_000, &LOCK);
    f.env.ledger().with_mut(|l| l.timestamp += LOCK + 1);
    f.check(&f.staker, "unlock", (&f.staker,));
    assert_eq!(f.client().get_staker_info(&f.staker).staked_amount, 0);
}

#[test]
fn test_emergency_withdraw_requires_staker_auth() {
    let f = Fixture::with_stake();
    f.client().set_emergency_mode(&f.admin, &true);
    f.check(&f.staker, "emergency_withdraw", (&f.staker,));
    assert_eq!(f.client().get_staker_info(&f.staker).staked_amount, 0);
}
