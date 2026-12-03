/**
 * AmmPool — typed wrapper for the Soroban AMM contract — Issue #104
 *
 * Provides human-readable error decoding, a `simulate` helper that composes
 * `simulate_swap` + `get_amount_out`, and typed wrappers for every public
 * AMM function.
 */

import {
  Contract,
  rpc as StellarRpc,
  nativeToScVal,
  scValToNative,
  xdr,
  Address,
} from "@stellar/stellar-sdk";
import type {
  AddLiquidityParams,
  CircuitBreakerConfig,
  NetworkConfig,
  PoolInfo,
  RemoveLiquidityParams,
  SwapParams,
  SwapSimulation,
} from "./types.js";
import { AmmErrors, AmmErrorNames } from "./types.js";
import type { AmmErrorCode, AmmErrorKey } from "./types.js";
import { simulateRead } from "./internal/simulate.js";
import { invoke } from "./internal/invoke.js";
import type { InvocationResult, InvokeOptions, Signer } from "./internal/invoke.js";
import { requireBigInt, requireBoolean, requireText, toBigInt } from "./internal/decode.js";

// ── Helpers ────────────────────────────────────────────────────────────────────

function i128(value: bigint): xdr.ScVal {
  return nativeToScVal(value, { type: "i128" });
}

function u64(value: bigint): xdr.ScVal {
  return nativeToScVal(value, { type: "u64" });
}

function addr(address: string): xdr.ScVal {
  return nativeToScVal(Address.fromString(address));
}

function optAddr(address?: string | null): xdr.ScVal {
  if (address === undefined || address === null) return xdr.ScVal.scvVoid();
  return xdr.ScVal.scvVec([addr(address)]);
}

function bytesN32(hash: string | Uint8Array): xdr.ScVal {
  const bytes = typeof hash === "string" ? Buffer.from(hash, "hex") : Buffer.from(hash);
  if (bytes.length !== 32) {
    throw new RangeError(`expected 32-byte WASM hash, got ${bytes.length} bytes`);
  }
  return nativeToScVal(bytes, { type: "bytes" });
}

/**
 * A contract-returned `AmmError`, decoded from the numeric discriminant Soroban
 * reports. Carries the discriminant and its symbolic name so callers can branch
 * on the specific failure rather than string-matching the message.
 */
export class AmmContractError extends Error {
  /** Numeric discriminant, matching `AmmError` in contracts/amm/src/lib.rs. */
  readonly code: AmmErrorCode;
  /** Symbolic variant name, e.g. `"Paused"`. */
  readonly name: AmmErrorKey;
  /** Unmodified message reported by the RPC server. */
  readonly rawMessage: string;

  constructor(code: AmmErrorCode, rawMessage: string) {
    super(`AMM error: ${AmmErrors[code]}`);
    this.code = code;
    this.name = AmmErrorNames[code];
    this.rawMessage = rawMessage;
  }
}

/**
 * Matches the numeric-coded form Soroban RPC uses to report a contract-returned
 * error, e.g. `Error(Contract, #6)`. Whitespace is tolerated because the exact
 * spacing varies between RPC versions and SDK error wrappers.
 */
const CONTRACT_ERROR_PATTERN = /Error\s*\(\s*Contract\s*,\s*#(\d+)\s*\)/;

/**
 * Decode a simulation or RPC failure into a friendly, typed AMM error.
 *
 * Soroban reports contract errors as `Error(Contract, #N)` where `N` is the
 * `AmmError` discriminant — never as descriptive English text, which is why the
 * previous substring match against phrases like "contract is paused" could never
 * fire. We parse the discriminant and look it up in {@link AmmErrors}, falling
 * back to the raw message when no discriminant is present (host errors, network
 * failures) or when the discriminant is one this SDK does not know.
 */
export function decodeError(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  const match = CONTRACT_ERROR_PATTERN.exec(msg);
  if (match) {
    const code = Number(match[1]);
    if (code in AmmErrors) {
      return new AmmContractError(code as AmmErrorCode, msg);
    }
    return new Error(`AMM error: unknown contract error #${code}: ${msg}`);
  }
  return new Error(`AMM error: ${msg}`);
}

// ── AmmPool class ─────────────────────────────────────────────────────────────

export class AmmPool {
  private readonly server: StellarRpc.Server;
  private readonly contract: Contract;
  private readonly networkPassphrase: string;

  constructor(config: NetworkConfig) {
    this.server = new StellarRpc.Server(config.rpcUrl);
    this.contract = new Contract(config.contractId);
    this.networkPassphrase = config.networkPassphrase;
  }

  // ── Read-only helpers ──────────────────────────────────────────────────────

  private async simulate(method: string, ...args: xdr.ScVal[]): Promise<xdr.ScVal> {
    return simulateRead(
      this.server,
      this.contract,
      this.networkPassphrase,
      method,
      args,
      decodeError
    );
  }

  private async execute<T>(method: string, args: xdr.ScVal[], signer: Signer, options?: InvokeOptions): Promise<InvocationResult<T>> {
    return invoke<T>({
      server: this.server,
      contract: this.contract,
      method,
      args,
      source: await signer.publicKey(),
      signer,
      networkPassphrase: this.networkPassphrase,
      decodeError,
      ...options,
    });
  }

  // ── Pool info ──────────────────────────────────────────────────────────────

  private decodeInfo(native: Record<string, unknown>): Omit<PoolInfo, "isPaused"> {
    return {
      tokenA: requireText(native, "token_a", "PoolInfo"),
      tokenB: requireText(native, "token_b", "PoolInfo"),
      reserveA: requireBigInt(native, "reserve_a", "PoolInfo"),
      reserveB: requireBigInt(native, "reserve_b", "PoolInfo"),
      totalShares: requireBigInt(native, "total_shares", "PoolInfo"),
      feeBps: requireBigInt(native, "fee_bps", "PoolInfo"),
      protocolFeeBps: requireBigInt(native, "protocol_fee_bps", "PoolInfo"),
      lpRebateBps: requireBigInt(native, "lp_rebate_bps", "PoolInfo"),
      feeRecipient: requireText(native, "fee_recipient", "PoolInfo"),
      flashLoanFeeBps: requireBigInt(native, "flash_loan_fee_bps", "PoolInfo"),
      admin: requireText(native, "admin", "PoolInfo"),
    };
  }

  /** Fetch pool fields in one RPC call, without querying pause status. */
  async getInfoLight(): Promise<Omit<PoolInfo, "isPaused">> {
    const raw = await this.simulate("get_info");
    return this.decodeInfo(scValToNative(raw) as Record<string, unknown>);
  }

  /**
   * Fetch full pool state, including pause status. `get_info` and `is_paused`
   * are simulated concurrently, so this performs two RPC calls.
   */
  async getInfo(): Promise<PoolInfo> {
    const [infoRaw, pausedRaw] = await Promise.all([
      this.simulate("get_info"),
      this.simulate("is_paused"),
    ]);
    const paused: unknown = scValToNative(pausedRaw);
    if (typeof paused !== "boolean") {
      throw new TypeError(`expected a boolean contract value for is_paused, got ${typeof paused}`);
    }
    return {
      ...this.decodeInfo(scValToNative(infoRaw) as Record<string, unknown>),
      isPaused: paused,
    };
  }

  /** Return protocol fees accrued but not yet withdrawn — read-only. */
  async getAccruedFees(): Promise<{ accruedA: bigint; accruedB: bigint }> {
    const raw = await this.simulate("get_accrued_fees");
    const native = scValToNative(raw) as [unknown, unknown];
    return {
      accruedA: toBigInt(native[0]),
      accruedB: toBigInt(native[1]),
    };
  }

  /**
   * Return the flash-loan fee in basis points.
   *
   * The contract has no exported `get_flash_loan_fee_bps` view — it is a private
   * helper — so this reads the field from `get_info` instead.
   */
  async getFlashLoanFeeBps(): Promise<bigint> {
    const info = await this.getInfoLight();
    return info.flashLoanFeeBps;
  }

  /** Return the LP share balance of `address`. */
  async sharesOf(address: string): Promise<bigint> {
    const raw = await this.simulate("shares_of", addr(address));
    return toBigInt(scValToNative(raw));
  }

  // ── Swap simulation ────────────────────────────────────────────────────────

  /**
   * Simulate a swap and return the output, fee and price impact.
   *
   * Calls the contract's `simulate_swap` and decodes its `SwapSimulation`
   * verbatim — fee, spot price, effective price and price impact are all
   * computed in-contract, so this can never disagree with the swap the pool
   * would execute. No transaction is submitted.
   */
  async simulateSwap(
    tokenIn: string,
    amountIn: bigint
  ): Promise<SwapSimulation> {
    const raw = await this.simulate("simulate_swap", addr(tokenIn), i128(amountIn));
    const native = scValToNative(raw) as Record<string, unknown>;
    return {
      amountIn,
      amountOut: requireBigInt(native, "amount_out", "SwapSimulation"),
      feeAmount: requireBigInt(native, "fee_amount", "SwapSimulation"),
      priceImpactBps: Number(requireBigInt(native, "price_impact_bps", "SwapSimulation")),
      effectivePrice: requireBigInt(native, "effective_price", "SwapSimulation"),
      spotPrice: requireBigInt(native, "spot_price", "SwapSimulation"),
    };
  }

  /** Return the amount out for `amountIn` of `tokenIn` (on-chain query). */
  async getAmountOut(tokenIn: string, amountIn: bigint): Promise<bigint> {
    const raw = await this.simulate("get_amount_out", addr(tokenIn), i128(amountIn));
    return toBigInt(scValToNative(raw));
  }

  /** Return the amount in required to receive `amountOut` of `tokenOut`. */
  async getAmountIn(tokenOut: string, amountOut: bigint): Promise<bigint> {
    const raw = await this.simulate("get_amount_in", addr(tokenOut), i128(amountOut));
    return toBigInt(scValToNative(raw));
  }

  async swap(input: SwapParams, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<bigint>> {
    return this.execute("swap", [addr(input.trader), addr(input.tokenIn), i128(input.amountIn), i128(input.minAmountOut), nativeToScVal(input.deadline, { type: "u64" })], signer, options);
  }

  async swapExactOut(trader: string, tokenOut: string, amountOut: bigint, maxIn: bigint, deadline: bigint, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<bigint>> {
    return this.execute("swap_exact_out", [addr(trader), addr(tokenOut), i128(amountOut), i128(maxIn), nativeToScVal(deadline, { type: "u64" })], signer, options);
  }

  async addLiquidity(input: AddLiquidityParams, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<bigint>> {
    return this.execute("add_liquidity", [addr(input.provider), i128(input.amountA), i128(input.amountB), i128(input.minShares), nativeToScVal(input.deadline, { type: "u64" })], signer, options);
  }

  async removeLiquidity(input: RemoveLiquidityParams, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<[bigint, bigint]>> {
    return this.execute("remove_liquidity", [addr(input.provider), i128(input.shares), i128(input.minAmountA), i128(input.minAmountB), nativeToScVal(input.deadline, { type: "u64" })], signer, options);
  }

  async removeLiquidityOneSided(provider: string, shares: bigint, tokenOut: string, minOut: bigint, deadline: bigint, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<bigint>> {
    return this.execute("remove_liquidity_one_sided", [addr(provider), i128(shares), addr(tokenOut), i128(minOut), nativeToScVal(deadline, { type: "u64" })], signer, options);
  }

  async flashLoan(receiver: string, amountA: bigint, amountB: bigint, data: Uint8Array, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<[bigint, bigint]>> {
    return this.execute("flash_loan", [addr(receiver), i128(amountA), i128(amountB), nativeToScVal(data, { type: "bytes" })], signer, options);
  }

  // ── Fee-on-transfer operations ─────────────────────────────────────────────

  /** Parameters for `swap_fot`. */
  swapFotParams(
    trader: string,
    tokenIn: string,
    amountIn: bigint,
    minOut: bigint,
    minReceived: bigint,
    deadline: bigint,
    referrer?: string | null
  ): xdr.ScVal[] {
    return [
      addr(trader),
      addr(tokenIn),
      i128(amountIn),
      i128(minOut),
      i128(minReceived),
      u64(deadline),
      optAddr(referrer),
    ];
  }

  async swapFot(
    trader: string,
    tokenIn: string,
    amountIn: bigint,
    minOut: bigint,
    minReceived: bigint,
    deadline: bigint,
    referrer: string | null | undefined,
    signer: Signer,
    options?: InvokeOptions
  ): Promise<InvocationResult<bigint>> {
    return this.execute(
      "swap_fot",
      this.swapFotParams(trader, tokenIn, amountIn, minOut, minReceived, deadline, referrer),
      signer,
      options
    );
  }

  /** Parameters for `add_liquidity_fot`. */
  addLiquidityFotParams(
    provider: string,
    amountA: bigint,
    amountB: bigint,
    minReceivedA: bigint,
    minReceivedB: bigint,
    minShares: bigint,
    deadline: bigint
  ): xdr.ScVal[] {
    return [
      addr(provider),
      i128(amountA),
      i128(amountB),
      i128(minReceivedA),
      i128(minReceivedB),
      i128(minShares),
      u64(deadline),
    ];
  }

  async addLiquidityFot(
    provider: string,
    amountA: bigint,
    amountB: bigint,
    minReceivedA: bigint,
    minReceivedB: bigint,
    minShares: bigint,
    deadline: bigint,
    signer: Signer,
    options?: InvokeOptions
  ): Promise<InvocationResult<[bigint, bigint, bigint]>> {
    return this.execute(
      "add_liquidity_fot",
      this.addLiquidityFotParams(provider, amountA, amountB, minReceivedA, minReceivedB, minShares, deadline),
      signer,
      options
    );
  }

  // ── Admin & lifecycle operations ───────────────────────────────────────────

  /** Parameters for `pause`. */
  pauseParams(): xdr.ScVal[] {
    return [];
  }

  async pause(signer: Signer, options?: InvokeOptions): Promise<InvocationResult<void>> {
    return this.execute("pause", this.pauseParams(), signer, options);
  }

  /** Parameters for `unpause`. */
  unpauseParams(): xdr.ScVal[] {
    return [];
  }

  async unpause(signer: Signer, options?: InvokeOptions): Promise<InvocationResult<void>> {
    return this.execute("unpause", this.unpauseParams(), signer, options);
  }

  /** Parameters for `update_fee`. */
  updateFeeParams(newFeeBps: bigint): xdr.ScVal[] {
    return [i128(newFeeBps)];
  }

  async updateFee(newFeeBps: bigint, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<void>> {
    return this.execute("update_fee", this.updateFeeParams(newFeeBps), signer, options);
  }

  /** Parameters for `update_flash_loan_fee`. */
  updateFlashLoanFeeParams(newFeeBps: bigint): xdr.ScVal[] {
    return [i128(newFeeBps)];
  }

  async updateFlashLoanFee(newFeeBps: bigint, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<void>> {
    return this.execute("update_flash_loan_fee", this.updateFlashLoanFeeParams(newFeeBps), signer, options);
  }

  /** Parameters for `set_protocol_fee`. */
  setProtocolFeeParams(admin: string, recipient: string, protocolFeeBps: bigint): xdr.ScVal[] {
    return [addr(admin), addr(recipient), i128(protocolFeeBps)];
  }

  async setProtocolFee(
    admin: string,
    recipient: string,
    protocolFeeBps: bigint,
    signer: Signer,
    options?: InvokeOptions
  ): Promise<InvocationResult<void>> {
    return this.execute(
      "set_protocol_fee",
      this.setProtocolFeeParams(admin, recipient, protocolFeeBps),
      signer,
      options
    );
  }

  /** Parameters for `set_lp_rebate`. */
  setLpRebateParams(admin: string, lpRebateBps: bigint): xdr.ScVal[] {
    return [addr(admin), i128(lpRebateBps)];
  }

  async setLpRebate(
    admin: string,
    lpRebateBps: bigint,
    signer: Signer,
    options?: InvokeOptions
  ): Promise<InvocationResult<void>> {
    return this.execute("set_lp_rebate", this.setLpRebateParams(admin, lpRebateBps), signer, options);
  }

  /** Parameters for `set_oracle`. */
  setOracleParams(admin: string, oracle?: string | null): xdr.ScVal[] {
    return [addr(admin), optAddr(oracle)];
  }

  async setOracle(
    admin: string,
    oracle: string | null | undefined,
    signer: Signer,
    options?: InvokeOptions
  ): Promise<InvocationResult<void>> {
    return this.execute("set_oracle", this.setOracleParams(admin, oracle), signer, options);
  }

  /** Parameters for `set_max_oracle_deviation_bps`. */
  setMaxOracleDeviationBpsParams(admin: string, maxDeviationBps: bigint): xdr.ScVal[] {
    return [addr(admin), i128(maxDeviationBps)];
  }

  async setMaxOracleDeviationBps(
    admin: string,
    maxDeviationBps: bigint,
    signer: Signer,
    options?: InvokeOptions
  ): Promise<InvocationResult<void>> {
    return this.execute(
      "set_max_oracle_deviation_bps",
      this.setMaxOracleDeviationBpsParams(admin, maxDeviationBps),
      signer,
      options
    );
  }

  /** Parameters for `set_lp_locker`. */
  setLpLockerParams(locker: string): xdr.ScVal[] {
    return [addr(locker)];
  }

  async setLpLocker(locker: string, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<void>> {
    return this.execute("set_lp_locker", this.setLpLockerParams(locker), signer, options);
  }

  /** Parameters for `propose_admin`. */
  proposeAdminParams(currentAdmin: string, newAdmin: string): xdr.ScVal[] {
    return [addr(currentAdmin), addr(newAdmin)];
  }

  async proposeAdmin(
    currentAdmin: string,
    newAdmin: string,
    signer: Signer,
    options?: InvokeOptions
  ): Promise<InvocationResult<void>> {
    return this.execute("propose_admin", this.proposeAdminParams(currentAdmin, newAdmin), signer, options);
  }

  /** Parameters for `accept_admin`. */
  acceptAdminParams(newAdmin: string): xdr.ScVal[] {
    return [addr(newAdmin)];
  }

  async acceptAdmin(newAdmin: string, signer: Signer, options?: InvokeOptions): Promise<InvocationResult<void>> {
    return this.execute("accept_admin", this.acceptAdminParams(newAdmin), signer, options);
  }

  /** Parameters for `upgrade`. */
  upgradeParams(newWasmHash: string | Uint8Array): xdr.ScVal[] {
    return [bytesN32(newWasmHash)];
  }

  async upgrade(
    newWasmHash: string | Uint8Array,
    signer: Signer,
    options?: InvokeOptions
  ): Promise<InvocationResult<void>> {
    return this.execute("upgrade", this.upgradeParams(newWasmHash), signer, options);
  }

  /** Parameters for `withdraw_protocol_fees`. */
  withdrawProtocolFeesParams(): xdr.ScVal[] {
    return [];
  }

  async withdrawProtocolFees(signer: Signer, options?: InvokeOptions): Promise<InvocationResult<[bigint, bigint]>> {
    return this.execute("withdraw_protocol_fees", this.withdrawProtocolFeesParams(), signer, options);
  }

  /** Return the current swap fee in basis points via `get_fee_info`. */
  async getFeeInfo(): Promise<bigint> {
    const raw = await this.simulate("get_fee_info");
    return toBigInt(scValToNative(raw));
  }

  private decodeCircuitBreakerConfig(native: Record<string, unknown>): CircuitBreakerConfig {
    return {
      thresholdBps: requireBigInt(native, "threshold_bps", "CircuitBreakerConfig"),
      cooldownSecs: requireBigInt(native, "cooldown_secs", "CircuitBreakerConfig"),
      triggeredAt: requireBigInt(native, "triggered_at", "CircuitBreakerConfig"),
      tripped: requireBoolean(native, "tripped", "CircuitBreakerConfig"),
    };
  }

  /** Return the current circuit breaker configuration via `get_circuit_breaker_config`. */
  async getCircuitBreakerConfig(): Promise<CircuitBreakerConfig> {
    const raw = await this.simulate("get_circuit_breaker_config");
    return this.decodeCircuitBreakerConfig(scValToNative(raw) as Record<string, unknown>);
  }

  /** Parameters for `set_circuit_breaker_config`. */
  setCircuitBreakerConfigParams(thresholdBps: bigint, cooldownSecs: bigint): xdr.ScVal[] {
    return [i128(thresholdBps), u64(cooldownSecs)];
  }

  async setCircuitBreakerConfig(
    thresholdBps: bigint,
    cooldownSecs: bigint,
    signer: Signer,
    options?: InvokeOptions
  ): Promise<InvocationResult<void>> {
    return this.execute(
      "set_circuit_breaker_config",
      this.setCircuitBreakerConfigParams(thresholdBps, cooldownSecs),
      signer,
      options
    );
  }

  /** Parameters for `trip_circuit_breaker`. */
  tripCircuitBreakerParams(): xdr.ScVal[] {
    return [];
  }

  async tripCircuitBreaker(signer: Signer, options?: InvokeOptions): Promise<InvocationResult<void>> {
    return this.execute("trip_circuit_breaker", this.tripCircuitBreakerParams(), signer, options);
  }

  /** Parameters for `try_circuit_breaker_recovery`. */
  tryCircuitBreakerRecoveryParams(): xdr.ScVal[] {
    return [];
  }

  async tryCircuitBreakerRecovery(signer: Signer, options?: InvokeOptions): Promise<InvocationResult<boolean>> {
    return this.execute("try_circuit_breaker_recovery", this.tryCircuitBreakerRecoveryParams(), signer, options);
  }

  // ── Contract ID ────────────────────────────────────────────────────────────

  get contractId(): string {
    return this.contract.contractId();
  }
}
