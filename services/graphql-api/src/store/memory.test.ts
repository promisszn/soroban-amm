/**
 * Unit tests for the in-memory AnalyticsStore used by the RPC ingestion layer.
 * Run with: node --test dist/store/memory.test.js
 *
 * These cover the store-level guarantees the ingester relies on — idempotent
 * event appends keyed by (ledger, txHash, eventIndex) and cursor persistence —
 * independently of any indexer.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStore } from "./memory.js";
import type { HealthAlert, PoolEvent } from "./interface.js";
import { asSeconds } from "../time.js";

function event(overrides: Partial<PoolEvent> = {}): PoolEvent {
  return {
    id: "evt-1",
    poolId: "pool-1",
    type: "swap",
    timestamp: asSeconds(1_723_000_000),
    ledger: 1000,
    txHash: "tx-1",
    eventIndex: 0,
    payload: { amountIn: 1000, fee: 3 },
    ...overrides,
  };
}

describe("MemoryStore event idempotency", () => {
  it("stores an event appended twice only once", async () => {
    const store = new MemoryStore();
    await store.appendEvent(event());
    await store.appendEvent(event());

    assert.equal((await store.getRecentEvents(10)).length, 1);
  });

  it("treats events differing only in eventIndex as distinct", async () => {
    const store = new MemoryStore();
    await store.appendEvent(event({ id: "evt-1", eventIndex: 0 }));
    await store.appendEvent(event({ id: "evt-2", eventIndex: 1 }));

    assert.equal((await store.getRecentEvents(10)).length, 2);
  });

  it("treats events differing only in txHash as distinct", async () => {
    const store = new MemoryStore();
    await store.appendEvent(event({ id: "evt-1", txHash: "tx-1" }));
    await store.appendEvent(event({ id: "evt-2", txHash: "tx-2" }));

    assert.equal((await store.getRecentEvents(10)).length, 2);
  });
});

describe("MemoryStore event queries", () => {
  it("filters queryEvents by pool and inclusive time range", async () => {
    const store = new MemoryStore();
    await store.appendEvent(event({ id: "a", eventIndex: 0, timestamp: asSeconds(100) }));
    await store.appendEvent(event({ id: "b", eventIndex: 1, timestamp: asSeconds(200) }));
    await store.appendEvent(event({ id: "c", eventIndex: 2, timestamp: asSeconds(300) }));
    await store.appendEvent(
      event({ id: "d", eventIndex: 3, timestamp: asSeconds(200), poolId: "pool-2" }),
    );

    const ids = (await store.queryEvents("pool-1", asSeconds(200), asSeconds(300))).map((e) => e.id);
    assert.deepEqual(ids, ["b", "c"]);
  });

  it("returns getRecentEvents newest first", async () => {
    const store = new MemoryStore();
    await store.appendEvent(event({ id: "first", eventIndex: 0 }));
    await store.appendEvent(event({ id: "second", eventIndex: 1 }));

    const ids = (await store.getRecentEvents(10)).map((e) => e.id);
    assert.deepEqual(ids, ["second", "first"]);
  });
});

describe("MemoryStore ingestion cursor", () => {
  it("starts with no cursor", async () => {
    const store = new MemoryStore();
    assert.equal(await store.getCursor("C1"), null);
  });

  it("returns the cursor that was last persisted", async () => {
    const store = new MemoryStore();
    const cursor = {
      contractId: "C1",
      ledger: 1000,
      txHash: "tx-1",
      eventIndex: 0,
      updatedAt: asSeconds(1_723_000_000),
    };
    await store.setCursor(cursor);
    await store.setCursor({ ...cursor, ledger: 1001 });

    assert.deepEqual(await store.getCursor("C1"), { ...cursor, ledger: 1001 });
  });

  it("tracks each contract's cursor independently", async () => {
    const store = new MemoryStore();
    const base = { ledger: 1000, txHash: "tx-1", eventIndex: 0, updatedAt: asSeconds(1) };
    await store.setCursor({ ...base, contractId: "C1", ledger: 1000 });
    await store.setCursor({ ...base, contractId: "C2", ledger: 2000 });

    assert.equal((await store.getCursor("C1"))?.ledger, 1000);
    assert.equal((await store.getCursor("C2"))?.ledger, 2000);
    assert.equal(await store.getCursor("C3"), null);
  });
});

describe("MemoryStore matches SqliteStore ordering and limits", () => {
  const at = (id: string, timestamp: number, ledger: number, eventIndex = 0) =>
    event({ id, timestamp: asSeconds(timestamp), ledger, eventIndex, txHash: id });
  // Alerts carry no id of their own, so the extra field only labels them here.
  const alert = (id: string, firedAt: number): HealthAlert & { id: string } => ({
    id, poolId: "pool-1", metric: "tvl", threshold: 1, currentValue: 2, firedAt: asSeconds(firedAt),
  });
  const ids = (rows: unknown[]) => rows.map((row) => (row as { id: string }).id);

  it("orders out-of-order events by timestamp, ledger, then event index", async () => {
    const store = new MemoryStore();
    for (const e of [at("d", 200, 5), at("c", 100, 9), at("b", 100, 8, 1), at("a", 100, 8, 0)]) {
      await store.appendEvent(e);
    }
    assert.deepEqual(ids(await store.queryEvents("pool-1", asSeconds(0), asSeconds(1000))), ["a", "b", "c", "d"]);
    assert.deepEqual(ids(await store.queryEvents("pool-1", asSeconds(0), asSeconds(1000), 1)), ["a"]);
    assert.deepEqual(ids(await store.getEventsSince(asSeconds(0))), ["a", "b", "c", "d"]);
    assert.deepEqual(ids(await store.getRecentEvents(2)), ["d", "c"]);
  });

  it("returns nothing for a limit of 0", async () => {
    const store = new MemoryStore();
    await store.appendEvent(at("a", 100, 1));
    await store.recordAlert(alert("x", 1));
    assert.deepEqual(await store.queryEvents("pool-1", asSeconds(0), asSeconds(1000), 0), []);
    assert.deepEqual(await store.getRecentEvents(0), []);
    assert.deepEqual(await store.getFiredAlerts(undefined, 0), []);
  });

  it("orders fired alerts newest first, latest insert first on a tie", async () => {
    const store = new MemoryStore();
    for (const a of [alert("old", 10), alert("tie-1", 20), alert("tie-2", 20), alert("mid", 15)]) {
      await store.recordAlert(a);
    }
    assert.deepEqual(ids(await store.getFiredAlerts()), ["tie-2", "tie-1", "mid", "old"]);
  });

  it("does not drop the newest alerts at the cap after a read", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 1000; i++) await store.recordAlert(alert(`a${i}`, i));
    await store.getFiredAlerts();
    await store.recordAlert(alert("a1000", 1000));
    const kept = ids(await store.getFiredAlerts(undefined, 1000));
    assert.deepEqual(kept.slice(0, 2), ["a1000", "a999"]);
    assert.ok(!kept.includes("a0"), "the oldest alert is the one evicted");
  });
});
