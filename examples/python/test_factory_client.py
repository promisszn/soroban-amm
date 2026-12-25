from __future__ import annotations

from typing import Any
from unittest.mock import Mock

import pytest
from stellar_sdk import Keypair
from stellar_sdk.address import Address
from stellar_sdk.xdr import SCValType

import factory_client
from common import ConfigError

SOURCE_KP = Keypair.random()
CALLER = SOURCE_KP.public_key
TOKEN_A = Keypair.random().public_key
TOKEN_B = Keypair.random().public_key
POOL_ADDR = Keypair.random().public_key
GOV_ADDR = Keypair.random().public_key


# ---------- validate_fee_tier ----------


@pytest.mark.parametrize("raw,expected", [(0, 0), ("1", 1), (2, 2), ("3", 3)])
def test_validate_fee_tier_valid(raw: str | int, expected: int) -> None:
    assert factory_client.validate_fee_tier(raw) == expected


@pytest.mark.parametrize("raw", [-1, 4, 30, "abc", ""])
def test_validate_fee_tier_invalid(raw: str | int) -> None:
    with pytest.raises(ConfigError):
        factory_client.validate_fee_tier(raw)


# ---------- resolve_fee_tier ----------


def test_resolve_fee_tier_prefers_fee_tier_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FEE_TIER", "1")
    monkeypatch.setenv("FEE_BPS", "100")

    assert factory_client.resolve_fee_tier() == 1


def test_resolve_fee_tier_maps_legacy_fee_bps(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("FEE_TIER", raising=False)
    monkeypatch.setenv("FEE_BPS", "30")

    assert factory_client.resolve_fee_tier() == 2
    assert "deprecated" in capsys.readouterr().out.lower()


def test_resolve_fee_tier_defaults_to_tier_2(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("FEE_TIER", raising=False)
    monkeypatch.delenv("FEE_BPS", raising=False)

    assert factory_client.resolve_fee_tier() == 2


@pytest.mark.parametrize("bad_bps", ["not-a-number", "25"])
def test_resolve_fee_tier_rejects_invalid_fee_bps(
    monkeypatch: pytest.MonkeyPatch, bad_bps: str
) -> None:
    monkeypatch.delenv("FEE_TIER", raising=False)
    monkeypatch.setenv("FEE_BPS", bad_bps)

    with pytest.raises(ConfigError):
        factory_client.resolve_fee_tier()


def test_resolve_fee_tier_rejects_invalid_fee_tier(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FEE_TIER", "99")
    monkeypatch.delenv("FEE_BPS", raising=False)

    with pytest.raises(ConfigError):
        factory_client.resolve_fee_tier()


# ---------- create_pool ----------


def test_create_pool_with_none_governance_wasm_hash(monkeypatch: pytest.MonkeyPatch) -> None:
    submitted = Mock(return_value=(Address(POOL_ADDR), None))
    monkeypatch.setattr(factory_client, "submit_contract_call", submitted)

    pool_addr, gov_addr = factory_client.create_pool(
        Mock(), SOURCE_KP, CALLER, TOKEN_A, TOKEN_B, 2
    )

    assert pool_addr == POOL_ADDR
    assert gov_addr is None
    contract_args = submitted.call_args.args[3:]
    assert len(contract_args) == 5
    assert contract_args[4].type == SCValType.SCV_VOID


def test_create_pool_with_valid_governance_wasm_hash_encodes_bare_bytes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    submitted = Mock(return_value=(Address(POOL_ADDR), Address(GOV_ADDR)))
    monkeypatch.setattr(factory_client, "submit_contract_call", submitted)
    wasm_hash = b"\xaa" * 32

    pool_addr, gov_addr = factory_client.create_pool(
        Mock(), SOURCE_KP, CALLER, TOKEN_A, TOKEN_B, 2, governance_wasm_hash=wasm_hash
    )

    assert pool_addr == POOL_ADDR
    assert gov_addr == GOV_ADDR
    contract_args = submitted.call_args.args[3:]
    assert len(contract_args) == 5
    gov_arg = contract_args[4]
    assert gov_arg.type == SCValType.SCV_BYTES
    assert gov_arg.bytes.sc_bytes == wasm_hash


def test_create_pool_rejects_invalid_governance_wasm_hash_length_before_rpc(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    submitted = Mock()
    monkeypatch.setattr(factory_client, "submit_contract_call", submitted)

    with pytest.raises(ValueError, match="32 bytes"):
        factory_client.create_pool(
            Mock(), SOURCE_KP, CALLER, TOKEN_A, TOKEN_B, 2, governance_wasm_hash=b"\xaa" * 16
        )

    submitted.assert_not_called()


def test_create_pool_parses_string_tuple_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    submitted = Mock(return_value=(POOL_ADDR, GOV_ADDR))
    monkeypatch.setattr(factory_client, "submit_contract_call", submitted)

    pool_addr, gov_addr = factory_client.create_pool(
        Mock(), SOURCE_KP, CALLER, TOKEN_A, TOKEN_B, 0
    )

    assert pool_addr == POOL_ADDR
    assert gov_addr == GOV_ADDR


# ---------- get_pool ----------


def test_get_pool_returns_none_when_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(factory_client, "simulate_contract_call", Mock(return_value=None))

    assert factory_client.get_pool(Mock(), TOKEN_A, TOKEN_B) is None


def test_get_pool_returns_address_string(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        factory_client, "simulate_contract_call", Mock(return_value=Address(POOL_ADDR))
    )

    assert factory_client.get_pool(Mock(), TOKEN_A, TOKEN_B) == POOL_ADDR


# ---------- all_pools ----------


def test_all_pools_empty(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(factory_client, "simulate_contract_call", Mock(return_value=[]))

    assert factory_client.all_pools(Mock()) == []


def test_all_pools_returns_list_of_addresses(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        factory_client,
        "simulate_contract_call",
        Mock(return_value=[Address(POOL_ADDR), GOV_ADDR]),
    )

    assert factory_client.all_pools(Mock()) == [POOL_ADDR, GOV_ADDR]


# ---------- main ----------


def _set_main_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("FACTORY_CONTRACT_ID", "CDUMMY" + "A" * 50)
    monkeypatch.setenv("SOURCE_SECRET", SOURCE_KP.secret)
    monkeypatch.setenv("TOKEN_A_CONTRACT_ID", TOKEN_A)
    monkeypatch.setenv("TOKEN_B_CONTRACT_ID", TOKEN_B)
    monkeypatch.setenv("FEE_TIER", "2")
    monkeypatch.delenv("FEE_BPS", raising=False)


def _mock_client(monkeypatch: pytest.MonkeyPatch) -> Mock:
    fake_client = Mock()
    fake_client.server = Mock()
    monkeypatch.setattr(factory_client, "ContractClient", Mock(return_value=fake_client))
    return fake_client


def test_main_skips_create_pool_when_pool_exists(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _set_main_env(monkeypatch)
    fake_client = _mock_client(monkeypatch)
    monkeypatch.setattr(factory_client, "get_pool", Mock(return_value=POOL_ADDR))
    create_mock = Mock()
    monkeypatch.setattr(factory_client, "create_pool", create_mock)
    monkeypatch.setattr(factory_client, "all_pools", Mock(return_value=[POOL_ADDR]))

    rc = factory_client.main([])

    assert rc == 0
    create_mock.assert_not_called()
    fake_client.server.close.assert_called_once()
    assert "skipping create_pool" in capsys.readouterr().out


def test_main_creates_pool_when_missing(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _set_main_env(monkeypatch)
    fake_client = _mock_client(monkeypatch)
    monkeypatch.setattr(factory_client, "get_pool", Mock(return_value=None))
    create_mock = Mock(return_value=(POOL_ADDR, None))
    monkeypatch.setattr(factory_client, "create_pool", create_mock)
    monkeypatch.setattr(factory_client, "all_pools", Mock(return_value=[POOL_ADDR]))

    rc = factory_client.main([])

    assert rc == 0
    create_mock.assert_called_once()
    fake_client.server.close.assert_called_once()
    out = capsys.readouterr().out
    assert POOL_ADDR in out
    assert "No governance contract was deployed" in out


def test_main_returns_1_when_create_pool_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_main_env(monkeypatch)
    fake_client = _mock_client(monkeypatch)
    monkeypatch.setattr(factory_client, "get_pool", Mock(return_value=None))

    def _boom(*_args: Any, **_kwargs: Any) -> Any:
        raise RuntimeError("rpc error")

    monkeypatch.setattr(factory_client, "create_pool", _boom)

    rc = factory_client.main([])

    assert rc == 1
    fake_client.server.close.assert_called_once()
