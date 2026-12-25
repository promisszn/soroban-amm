import assert from "node:assert/strict";
import { it } from "node:test";
import {
  Account,
  Contract,
  Keypair,
  Transaction,
  TransactionBuilder,
  SorobanDataBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { AmmPool } from "@soroban-amm/sdk";
import { makeKeypairSigner } from "./signer.js";

const networkPassphrase = "Test SDF Network ; September 2015";
const contractId = "CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526";
const tokenIn = "CABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAFNSZ";
const keypair = Keypair.random();
const trader = keypair.publicKey();
const deadline = 9_999_999_999n;

function loadSigner(secret: string | undefined) {
  const original = process.env.SIGNING_SECRET_KEY;
  try {
    if (secret === undefined) delete process.env.SIGNING_SECRET_KEY;
    else process.env.SIGNING_SECRET_KEY = secret;
    return makeKeypairSigner();
  } finally {
    if (original === undefined) delete process.env.SIGNING_SECRET_KEY;
    else process.env.SIGNING_SECRET_KEY = original;
  }
}

it("rejects missing and malformed example signing keys", () => {
  assert.throws(() => loadSigner(undefined), /SIGNING_SECRET_KEY is required/);
  assert.throws(() => loadSigner("invalid"), /not a valid Stellar secret key/);
});

it("signs the envelope for the requested network", async () => {
  const signer = loadSigner(keypair.secret());
  assert.equal(await signer.publicKey(), trader);
  const unsigned = new TransactionBuilder(new Account(trader, "100"), {
    fee: "100", networkPassphrase,
  }).addOperation(new Contract(contractId).call("swap")).setTimeout(30).build();
  const signed = TransactionBuilder.fromXDR(
    await signer.signTransaction(unsigned.toXDR(), networkPassphrase), networkPassphrase,
  );
  assert.equal(signed.signatures.length, 1);
  assert.ok(keypair.verify(signed.hash(), signed.signatures[0].signature));
});

it("signs and submits swap, add and remove once and decodes their ABI results", async () => {
  const submitted: Transaction[] = [];
  const retvals = [
    nativeToScVal(97_000n, { type: "i128" }),
    nativeToScVal(250n, { type: "i128" }),
    xdr.ScVal.scvVec([nativeToScVal(63n, { type: "i128" }), nativeToScVal(101n, { type: "i128" })]),
  ];
  let sequence = 100;
  const server = {
    getAccount: async (address: string) => {
      assert.equal(address, trader);
      return new Account(address, String(sequence++));
    },
    simulateTransaction: async () => ({
      _parsed: true, latestLedger: 99, minResourceFee: "0", transactionData: new SorobanDataBuilder(),
      result: { retval: retvals[submitted.length], auth: [] },
    }),
    prepareTransaction: async (tx: Transaction) => tx,
    sendTransaction: async (tx: Transaction) => {
      const parsed = TransactionBuilder.fromXDR(tx.toXDR(), networkPassphrase);
      assert.ok(parsed instanceof Transaction);
      assert.equal(parsed.source, trader);
      assert.equal(parsed.signatures.length, 1);
      assert.ok(keypair.verify(parsed.hash(), parsed.signatures[0].signature));
      submitted.push(parsed);
      return { status: "PENDING", hash: String(submitted.length) };
    },
    getTransaction: async (hash: string) => ({
      status: "SUCCESS", ledger: 100, returnValue: retvals[Number(hash) - 1],
    }),
  };
  const pool = new AmmPool({ rpcUrl: "https://stub", networkPassphrase, contractId });
  (pool as unknown as { server: typeof server }).server = server;
  const signer = loadSigner(keypair.secret());

  assert.deepEqual(await pool.swap(
    { trader, tokenIn, amountIn: 100_000n, minAmountOut: 97_000n, deadline }, signer,
  ), { hash: "1", ledger: 100, returnValue: 97_000n });
  assert.deepEqual(await pool.addLiquidity(
    { provider: trader, amountA: 100n, amountB: 200n, minShares: 1n, deadline }, signer,
  ), { hash: "2", ledger: 100, returnValue: 250n });
  assert.deepEqual(await pool.removeLiquidity(
    { provider: trader, shares: 200n, minAmountA: 1n, minAmountB: 1n, deadline }, signer,
  ), { hash: "3", ledger: 100, returnValue: [63n, 101n] });

  const args = submitted.map(tx => {
    const op = tx.operations[0];
    if (op.type !== "invokeHostFunction" || op.func.type !== "hostFunctionTypeInvokeContract") throw new Error("expected contract invocation");
    return op.func.invokeContract;
  });
  assert.deepEqual(args.map(arg => String(arg.functionName)), ["swap", "add_liquidity", "remove_liquidity"]);
  assert.equal(args[0].args[3].toXDR("base64"), nativeToScVal(97_000n, { type: "i128" }).toXDR("base64"));
  assert.equal(args[0].args[4].toXDR("base64"), nativeToScVal(deadline, { type: "u64" }).toXDR("base64"));
});

const CLIENT_ENV_KEYS = [
  "AMM_CONTRACT_ID",
  "TOKEN_IN_CONTRACT_ID",
  "SOURCE_ADDRESS",
  "LP_TOKEN_CONTRACT_ID",
  "FACTORY_CONTRACT_ID",
  "SIGNING_SECRET_KEY",
  "DRY_RUN",
  "ADD_LIQUIDITY",
  "REMOVE_LIQUIDITY",
  "SWAP_AMOUNT_IN",
  "DEADLINE_SECONDS",
  "SLIPPAGE_BPS",
] as const;

async function withEnv(
  overrides: Partial<Record<(typeof CLIENT_ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<void>,
): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of CLIENT_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const savedExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await fn();
  } finally {
    process.exitCode = savedExitCode;
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

it("imports dist/index.js without AMM_CONTRACT_ID and classifies missing config/signer errors cleanly", async () => {
  await withEnv({}, async () => {
    const mod = await import("./index.js");
    assert.equal(typeof mod.main, "function");

    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    try {
      await mod.main();
      assert.equal(process.exitCode, 1);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /^Invalid configuration: AMM_CONTRACT_ID is required/);
      assert.doesNotMatch(errors[0], /AMM contract call failed/);

      // Missing SIGNING_SECRET_KEY when DRY_RUN is not set should also be classified as Invalid configuration
      errors.length = 0;
      process.exitCode = undefined;
      process.env.AMM_CONTRACT_ID = contractId;
      process.env.TOKEN_IN_CONTRACT_ID = tokenIn;
      process.env.SOURCE_ADDRESS = trader;
      await mod.main();
      assert.equal(process.exitCode, 1);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /^Invalid configuration: SIGNING_SECRET_KEY is required/);
      assert.doesNotMatch(errors[0], /AMM contract call failed/);

      // Mismatched SIGNING_SECRET_KEY / SOURCE_ADDRESS should also be classified as Invalid configuration
      errors.length = 0;
      process.exitCode = undefined;
      process.env.SIGNING_SECRET_KEY = Keypair.random().secret();
      await mod.main();
      assert.equal(process.exitCode, 1);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /^Invalid configuration: SIGNING_SECRET_KEY does not match SOURCE_ADDRESS/);
      assert.doesNotMatch(errors[0], /AMM contract call failed/);
    } finally {
      console.error = origError;
    }
  });
});

it("skips token.symbol() on default swap, falls back to pool.sharesOf when LP_TOKEN_CONTRACT_ID is unset, and avoids duplicate balance() calls", async () => {
  const { main } = await import("./index.js");
  const lpTokenId = "CBLPTOKENCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAAA";

  const makeMockDeps = () => {
    const calls = {
      tokenSymbol: 0,
      tokenBalance: 0,
      sharesOf: 0,
      removeLiquidity: [] as bigint[],
    };
    const deps = {
      createPool: () => ({
        getInfo: async () => ({
          tokenA: tokenIn,
          tokenB: contractId,
          reserveA: 1_000_000n,
          reserveB: 1_000_000n,
          feeBps: 30,
          totalShares: 1_000_000n,
        } as unknown as Awaited<ReturnType<AmmPool["getInfo"]>>),
        simulateSwap: async (_tokenIn: string, amountIn: bigint) => ({
          amountIn,
          amountOut: 97_000n,
          priceImpactBps: 10n,
          fee: 300n,
        } as unknown as Awaited<ReturnType<AmmPool["simulateSwap"]>>),
        swap: async () => ({ hash: "swap-1", ledger: 100, returnValue: 97_000n }),
        addLiquidity: async () => ({ hash: "add-1", ledger: 101, returnValue: 250n }),
        removeLiquidity: async (params: { shares: bigint }) => {
          calls.removeLiquidity.push(params.shares);
          return { hash: "rem-1", ledger: 102, returnValue: [63n, 101n] as [bigint, bigint] };
        },
        sharesOf: async () => {
          calls.sharesOf += 1;
          return 420n;
        },
      }),
      createToken: () => ({
        symbol: async () => {
          calls.tokenSymbol += 1;
          return "USDC";
        },
        balance: async () => {
          calls.tokenBalance += 1;
          return 555n;
        },
      }),
    };
    return { calls, deps };
  };

  const origLog = console.log;
  console.log = () => {};
  try {
    // 1) REMOVE_LIQUIDITY=1 without LP_TOKEN_CONTRACT_ID, ADD_LIQUIDITY unset:
    //    - must NOT call token.symbol()
    //    - must fall back to pool.sharesOf() and call removeLiquidity with those shares
    //    - must NOT call TokenClient.balance()
    await withEnv(
      {
        AMM_CONTRACT_ID: contractId,
        TOKEN_IN_CONTRACT_ID: tokenIn,
        SOURCE_ADDRESS: trader,
        SIGNING_SECRET_KEY: keypair.secret(),
        REMOVE_LIQUIDITY: "1",
      },
      async () => {
        const { calls, deps } = makeMockDeps();
        await main(deps);
        assert.equal(process.exitCode, undefined);
        assert.equal(calls.tokenSymbol, 0);
        assert.equal(calls.tokenBalance, 0);
        assert.equal(calls.sharesOf, 1);
        assert.deepEqual(calls.removeLiquidity, [420n]);
      },
    );

    // 2) REMOVE_LIQUIDITY=1 WITH LP_TOKEN_CONTRACT_ID and ADD_LIQUIDITY=1:
    //    - must call token.symbol() once
    //    - must call TokenClient.balance() only ONCE (reused in step 6)
    //    - must NOT call pool.sharesOf()
    await withEnv(
      {
        AMM_CONTRACT_ID: contractId,
        TOKEN_IN_CONTRACT_ID: tokenIn,
        SOURCE_ADDRESS: trader,
        SIGNING_SECRET_KEY: keypair.secret(),
        LP_TOKEN_CONTRACT_ID: lpTokenId,
        ADD_LIQUIDITY: "1",
        REMOVE_LIQUIDITY: "1",
      },
      async () => {
        const { calls, deps } = makeMockDeps();
        await main(deps);
        assert.equal(process.exitCode, undefined);
        assert.equal(calls.tokenSymbol, 1);
        assert.equal(calls.tokenBalance, 1);
        assert.equal(calls.sharesOf, 0);
        assert.deepEqual(calls.removeLiquidity, [555n]);
      },
    );
  } finally {
    console.log = origLog;
  }
});
