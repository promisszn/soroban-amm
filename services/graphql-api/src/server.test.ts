import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createClient } from "graphql-ws";
import WebSocket from "ws";
import { startServer } from "./index.js";
import { asSeconds } from "./time.js";

describe("GraphQL transport", () => {
  it("serves health and publishes ingested events over graphql-ws", async (t) => {
    const previousStore = process.env.STORE_TYPE;
    process.env.STORE_TYPE = "memory";
    const running = await startServer(0);
    t.after(async () => {
      if (previousStore === undefined) delete process.env.STORE_TYPE;
      else process.env.STORE_TYPE = previousStore;
      await running.stop();
    });
    const address = running.httpServer.address();
    assert.ok(address && typeof address === "object");

    const health = await fetch(`http://localhost:${address.port}/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json() as { status: string }).status, "ok");

    const client = createClient({
      url: `ws://localhost:${address.port}/graphql`,
      webSocketImpl: WebSocket,
    });
    const received = new Promise<Record<string, unknown>>((resolve, reject) => {
      const unsubscribe = client.subscribe(
        { query: "subscription { poolEvent(poolId: \"pool-live\") { id poolId type } }" },
        {
          next: (result) => {
            resolve(result.data as Record<string, unknown>);
            unsubscribe();
          },
          error: reject,
          complete: () => {},
        },
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await running.store.appendEvent({
      id: "live-1", poolId: "pool-live", type: "swap", timestamp: asSeconds(100),
      ledger: 1, txHash: "tx-live", eventIndex: 0,
      payload: { amountIn: 10, amountOut: 9, token_in: "A", token_out: "B" },
    });
    await running.persistUpdate({
      id: "live-1", poolId: "pool-live", type: "swap", timestamp: asSeconds(100),
      ledger: 1, txHash: "tx-live", eventIndex: 0,
      payload: { amountIn: 10, amountOut: 9, token_in: "A", token_out: "B" },
    });
    const data = await received;
    assert.deepEqual(data, { poolEvent: { id: "live-1", poolId: "pool-live", type: "swap" } });
    await client.dispose();
  });
});

describe("numeric environment variables", () => {
  const names = ["STORE_TYPE", "PORT", "POLL_INTERVAL_MS", "START_LEDGER"];

  async function withEnv(env: Record<string, string>, run: () => Promise<void>): Promise<void> {
    const saved = names.map((name) => [name, process.env[name]] as const);
    for (const name of names) delete process.env[name];
    Object.assign(process.env, { STORE_TYPE: "memory" }, env);
    try {
      await run();
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  }

  it("rejects invalid values, naming the variable", async () => {
    const cases: Array<[string, string]> = [
      ["POLL_INTERVAL_MS", "abc"], ["POLL_INTERVAL_MS", "0"], ["POLL_INTERVAL_MS", "-100"], ["POLL_INTERVAL_MS", "10abc"],
      ["START_LEDGER", "abc"], ["START_LEDGER", "-5"], ["START_LEDGER", "1.5"],
    ];
    for (const [name, value] of cases) {
      await withEnv({ [name]: value }, () =>
        assert.rejects(startServer(0), new RegExp(`${name} must be an integer`), `${name}=${value}`));
    }
    for (const value of ["abc", "-1", "65536", "80x"]) {
      await withEnv({ PORT: value }, () => assert.rejects(startServer(), /PORT must be an integer/, value));
    }
  });

  it("honours PORT when no port is passed, and accepts valid values", async () => {
    await withEnv({ PORT: "0", POLL_INTERVAL_MS: "1000", START_LEDGER: "0" }, async () => {
      const running = await startServer();
      try {
        const address = running.httpServer.address();
        assert.ok(address && typeof address === "object");
        assert.notEqual(address.port, 4000);
      } finally {
        await running.stop();
      }
    });
  });
});
