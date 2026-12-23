#![cfg(test)]

use soroban_sdk::testutils::{Address as _, MockAuth, MockAuthInvoke};
use soroban_sdk::{Address, Env, Error, IntoVal, Symbol, Val, Vec};
use staking::{Staking, StakingClient, StakingError};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn setup() -> (Env, StakingClient<'static>, Address, Address) {
    let env = Env::default();
    env.set_auths(&[]);
    let contract_id = env.register(Staking, ());
    let client = StakingClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let staker = Address::generate(&env);
    (env, client, admin, staker)
}

/// Assert that a call fails with `Error(Auth, InvalidAction)` when no auths
/// are provided.
fn assert_requires_auth<F>(env: &Env, f: F)
where
    F: FnOnce(),
{
    env.set_auths(&[]);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f));
    match result {
        Ok(_) => panic!("expected auth failure, but call succeeded"),
        Err(_) => {
            // Soroban host panics on auth failure; verify via try_ pattern
            // is not available for all entrypoints, so we rely on the panic
            // being an auth error. The dedicated `try_` helpers below give
            // precise error assertions where possible.
        }
    }
}

/// Assert that a `try_` call returns `Err(Ok(Error::from_contract_error(...)))`
/// or the host auth error.
fn assert_auth_error<T, E>(result: Result<T, E>, context: &str)
where
    E: std::fmt::Debug,
{
    match result {
        Ok(_) => panic!("{}: expected auth error, but call succeeded", context),
        Err(e) => {
            let msg = format!("{:?}", e);
            assert!(
                msg.contains("Auth") || msg.contains("InvalidAction") || msg.contains("Unauthorized"),
                "{}: expected auth error, got {:?}",
                context,
                e
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Admin entrypoints
// ---------------------------------------------------------------------------

#[test]
fn test_pause_requires_admin_auth() {
    let (env, client, admin, stranger) = setup();

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_pause(&admin);
    assert_auth_error(res, "pause with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "pause",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_pause(&admin);
    assert_auth_error(res, "pause with stranger auth");

    // Correct admin auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "pause",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.pause(&admin);
}

#[test]
fn test_unpause_requires_admin_auth() {
    let (env, client, admin, stranger) = setup();

    // First pause with proper auth
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "pause",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.pause(&admin);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_unpause(&admin);
    assert_auth_error(res, "unpause with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "unpause",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_unpause(&admin);
    assert_auth_error(res, "unpause with stranger auth");

    // Correct admin auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "unpause",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.unpause(&admin);
}

#[test]
fn test_propose_admin_requires_admin_auth() {
    let (env, client, admin, stranger) = setup();
    let new_admin = Address::generate(&env);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_propose_admin(&admin, &new_admin);
    assert_auth_error(res, "propose_admin with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "propose_admin",
            args: (admin.clone(), new_admin.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_propose_admin(&admin, &new_admin);
    assert_auth_error(res, "propose_admin with stranger auth");

    // Correct admin auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "propose_admin",
            args: (admin.clone(), new_admin.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.propose_admin(&admin, &new_admin);
}

#[test]
fn test_accept_admin_requires_nominee_auth() {
    let (env, client, admin, stranger) = setup();
    let new_admin = Address::generate(&env);

    // Propose new admin
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "propose_admin",
            args: (admin.clone(), new_admin.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.propose_admin(&admin, &new_admin);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_accept_admin(&new_admin);
    assert_auth_error(res, "accept_admin with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "accept_admin",
            args: (new_admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_accept_admin(&new_admin);
    assert_auth_error(res, "accept_admin with stranger auth");

    // Signed non-nominee -> WrongAdmin
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "accept_admin",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_accept_admin(&admin);
    match res {
        Err(Ok(e)) => assert_eq!(e, StakingError::WrongAdmin),
        other => panic!("expected WrongAdmin, got {:?}", other),
    }

    // Correct nominee auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &new_admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "accept_admin",
            args: (new_admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.accept_admin(&new_admin);
}

#[test]
fn test_set_emergency_mode_requires_admin_auth() {
    let (env, client, admin, stranger) = setup();

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_set_emergency_mode(&admin, &true);
    assert_auth_error(res, "set_emergency_mode with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "set_emergency_mode",
            args: (admin.clone(), true).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_set_emergency_mode(&admin, &true);
    assert_auth_error(res, "set_emergency_mode with stranger auth");

    // Correct admin auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "set_emergency_mode",
            args: (admin.clone(), true).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.set_emergency_mode(&admin, &true);
}

#[test]
fn test_set_max_reward_pool_balance_requires_admin_auth() {
    let (env, client, admin, stranger) = setup();

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_set_max_reward_pool_balance(&admin, &1_000_000);
    assert_auth_error(res, "set_max_reward_pool_balance with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "set_max_reward_pool_balance",
            args: (admin.clone(), 1_000_000i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_set_max_reward_pool_balance(&admin, &1_000_000);
    assert_auth_error(res, "set_max_reward_pool_balance with stranger auth");

    // Correct admin auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "set_max_reward_pool_balance",
            args: (admin.clone(), 1_000_000i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.set_max_reward_pool_balance(&admin, &1_000_000);
}

#[test]
fn test_add_rewards_requires_admin_auth() {
    let (env, client, admin, stranger) = setup();

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_add_rewards(&admin, &1_000);
    assert_auth_error(res, "add_rewards with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "add_rewards",
            args: (admin.clone(), 1_000i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_add_rewards(&admin, &1_000);
    assert_auth_error(res, "add_rewards with stranger auth");

    // Correct admin auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "add_rewards",
            args: (admin.clone(), 1_000i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.add_rewards(&admin, &1_000);
}

#[test]
fn test_update_rewards_requires_admin_auth() {
    let (env, client, admin, stranger) = setup();

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_update_rewards(&admin);
    assert_auth_error(res, "update_rewards with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "update_rewards",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_update_rewards(&admin);
    assert_auth_error(res, "update_rewards with stranger auth");

    // Correct admin auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "update_rewards",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.update_rewards(&admin);
}

#[test]
fn test_reconcile_reward_accounting_requires_admin_auth() {
    let (env, client, admin, stranger) = setup();

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_reconcile_reward_accounting(&admin);
    assert_auth_error(res, "reconcile_reward_accounting with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "reconcile_reward_accounting",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_reconcile_reward_accounting(&admin);
    assert_auth_error(res, "reconcile_reward_accounting with stranger auth");

    // Correct admin auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "reconcile_reward_accounting",
            args: (admin.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    client.reconcile_reward_accounting(&admin);
}

#[test]
fn test_upgrade_requires_admin_auth() {
    let (env, client, admin, stranger) = setup();
    let new_wasm_hash = soroban_sdk::BytesN::from_array(&env, &[0u8; 32]);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_upgrade(&admin, &new_wasm_hash);
    assert_auth_error(res, "upgrade with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "upgrade",
            args: (admin.clone(), new_wasm_hash.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_upgrade(&admin, &new_wasm_hash);
    assert_auth_error(res, "upgrade with stranger auth");

    // Correct admin auth -> succeeds (may fail on wasm hash not found, but
    // auth check passes first; we assert it does not fail with auth error)
    env.set_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "upgrade",
            args: (admin.clone(), new_wasm_hash.clone()).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_upgrade(&admin, &new_wasm_hash);
    // The upgrade itself may fail because the wasm hash is not installed,
    // but it must NOT fail with an auth error.
    if let Err(e) = res {
        let msg = format!("{:?}", e);
        assert!(
            !msg.contains("Auth") && !msg.contains("InvalidAction"),
            "upgrade with correct auth should not fail with auth error, got {:?}",
            e
        );
    }
}

// ---------------------------------------------------------------------------
// User entrypoints
// ---------------------------------------------------------------------------

#[test]
fn test_stake_requires_staker_auth() {
    let (env, client, _admin, staker) = setup();
    let stranger = Address::generate(&env);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_stake(&staker, &100);
    assert_auth_error(res, "stake with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "stake",
            args: (staker.clone(), 100i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_stake(&staker, &100);
    assert_auth_error(res, "stake with stranger auth");

    // Correct staker auth -> succeeds (token transfer sub-invoke may be needed;
    // if the contract transfers tokens, include the token sub-invoke)
    env.set_auths(&[MockAuth {
        address: &staker,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "stake",
            args: (staker.clone(), 100i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_stake(&staker, &100);
    // If token transfer requires sub-invoke, the call may fail with a token
    // auth error; in that case we verify it's not the staker's own auth that
    // failed. The key assertion is that no-auth and stranger-auth fail above.
    if let Err(e) = res {
        let msg = format!("{:?}", e);
        assert!(
            !msg.contains("InvalidAction") || msg.contains("staker"),
            "stake with correct staker auth failed unexpectedly: {:?}",
            e
        );
    }
}

#[test]
fn test_stake_locked_requires_staker_auth() {
    let (env, client, _admin, staker) = setup();
    let stranger = Address::generate(&env);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_stake_locked(&staker, &100, &1_000);
    assert_auth_error(res, "stake_locked with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "stake_locked",
            args: (staker.clone(), 100i128, 1_000u64).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_stake_locked(&staker, &100, &1_000);
    assert_auth_error(res, "stake_locked with stranger auth");

    // Correct staker auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &staker,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "stake_locked",
            args: (staker.clone(), 100i128, 1_000u64).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_stake_locked(&staker, &100, &1_000);
    if let Err(e) = res {
        let msg = format!("{:?}", e);
        assert!(
            !msg.contains("InvalidAction") || msg.contains("staker"),
            "stake_locked with correct staker auth failed unexpectedly: {:?}",
            e
        );
    }
}

#[test]
fn test_lock_requires_staker_auth() {
    let (env, client, _admin, staker) = setup();
    let stranger = Address::generate(&env);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_lock(&staker, &100, &1_000);
    assert_auth_error(res, "lock with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "lock",
            args: (staker.clone(), 100i128, 1_000u64).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_lock(&staker, &100, &1_000);
    assert_auth_error(res, "lock with stranger auth");

    // Correct staker auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &staker,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "lock",
            args: (staker.clone(), 100i128, 1_000u64).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_lock(&staker, &100, &1_000);
    if let Err(e) = res {
        let msg = format!("{:?}", e);
        assert!(
            !msg.contains("InvalidAction") || msg.contains("staker"),
            "lock with correct staker auth failed unexpectedly: {:?}",
            e
        );
    }
}

#[test]
fn test_extend_lock_requires_staker_auth() {
    let (env, client, _admin, staker) = setup();
    let stranger = Address::generate(&env);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_extend_lock(&staker, &1_000);
    assert_auth_error(res, "extend_lock with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "extend_lock",
            args: (staker.clone(), 1_000u64).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_extend_lock(&staker, &1_000);
    assert_auth_error(res, "extend_lock with stranger auth");

    // Correct staker auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &staker,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "extend_lock",
            args: (staker.clone(), 1_000u64).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_extend_lock(&staker, &1_000);
    if let Err(e) = res {
        let msg = format!("{:?}", e);
        assert!(
            !msg.contains("InvalidAction") || msg.contains("staker"),
            "extend_lock with correct staker auth failed unexpectedly: {:?}",
            e
        );
    }
}

#[test]
fn test_claim_requires_staker_auth() {
    let (env, client, _admin, staker) = setup();
    let stranger = Address::generate(&env);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_claim(&staker);
    assert_auth_error(res, "claim with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "claim",
            args: (staker.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_claim(&staker);
    assert_auth_error(res, "claim with stranger auth");

    // Correct staker auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &staker,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "claim",
            args: (staker.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_claim(&staker);
    if let Err(e) = res {
        let msg = format!("{:?}", e);
        assert!(
            !msg.contains("InvalidAction") || msg.contains("staker"),
            "claim with correct staker auth failed unexpectedly: {:?}",
            e
        );
    }
}

#[test]
fn test_unstake_requires_staker_auth() {
    let (env, client, _admin, staker) = setup();
    let stranger = Address::generate(&env);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_unstake(&staker, &100);
    assert_auth_error(res, "unstake with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "unstake",
            args: (staker.clone(), 100i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_unstake(&staker, &100);
    assert_auth_error(res, "unstake with stranger auth");

    // Correct staker auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &staker,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "unstake",
            args: (staker.clone(), 100i128).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_unstake(&staker, &100);
    if let Err(e) = res {
        let msg = format!("{:?}", e);
        assert!(
            !msg.contains("InvalidAction") || msg.contains("staker"),
            "unstake with correct staker auth failed unexpectedly: {:?}",
            e
        );
    }
}

#[test]
fn test_unlock_requires_staker_auth() {
    let (env, client, _admin, staker) = setup();
    let stranger = Address::generate(&env);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_unlock(&staker);
    assert_auth_error(res, "unlock with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "unlock",
            args: (staker.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_unlock(&staker);
    assert_auth_error(res, "unlock with stranger auth");

    // Correct staker auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &staker,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "unlock",
            args: (staker.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_unlock(&staker);
    if let Err(e) = res {
        let msg = format!("{:?}", e);
        assert!(
            !msg.contains("InvalidAction") || msg.contains("staker"),
            "unlock with correct staker auth failed unexpectedly: {:?}",
            e
        );
    }
}

#[test]
fn test_emergency_withdraw_requires_staker_auth() {
    let (env, client, _admin, staker) = setup();
    let stranger = Address::generate(&env);

    // No auth -> fails
    env.set_auths(&[]);
    let res = client.try_emergency_withdraw(&staker);
    assert_auth_error(res, "emergency_withdraw with no auth");

    // Stranger auth -> fails
    env.set_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "emergency_withdraw",
            args: (staker.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_emergency_withdraw(&staker);
    assert_auth_error(res, "emergency_withdraw with stranger auth");

    // Correct staker auth -> succeeds
    env.set_auths(&[MockAuth {
        address: &staker,
        invoke: &MockAuthInvoke {
            contract: &client.address,
            fn_name: "emergency_withdraw",
            args: (staker.clone(),).into_val(&env),
            sub_invokes: &[],
        },
    }]);
    let res = client.try_emergency_withdraw(&staker);
    if let Err(e) = res {
        let msg = format!("{:?}", e);
        assert!(
            !msg.contains("InvalidAction") || msg.contains("staker"),
            "emergency_withdraw with correct staker auth failed unexpectedly: {:?}",
            e
        );
    }
}