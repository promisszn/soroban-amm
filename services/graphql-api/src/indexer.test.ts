/**
 * Unit tests for the graphql-api indexer (issue #854).
 * Run with: node --test dist/indexer.test.js
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  PoolIndexer,
  RETENTION_SECONDS,
  InvalidComparisonError,
  MAX_POOL_EVENTS_LIMIT,
  InvalidMetricError,
  InvalidThresholdError,
  seedDemoData,
  type AlertConfig,
  type PoolEvent,
} from "./indexer.js";
import { MemoryStore } from "./store/memory.js";
import { asSeconds, type Seconds } from "./time.js";

/** Fixed "now" (seconds) so tests don't depend on the wall clock. */
const NOW = asSeconds(1_800_000_000);

/** `NOW` shifted by `offsetSeconds`. */
function at(offsetSeconds: number): Seconds {
  return asSeconds(NOW + offsetSeconds);
}

function makeIndexer() {
  return new PoolIndexer(() => NOW, {
    p1: { tokenA: "XLM", tokenB: "USDC", tokenPrices: { XLM: 1, USDC: 1 } },
  });
}

function swapEvent(
  overrides: Partial<PoolEvent> & { poolId: string; id: string },
): PoolEvent {
  return {
    type: "swap",
    timestamp: NOW,
    payload: { amountIn: 500, amountOut: 600, fee: 5, token_in: "XLM", token_out: "USDC" },
    ...overrides,
  };
}

function addLiquidityEvent(
  overrides: Partial<PoolEvent> & { poolId: string; id: string },
): PoolEvent {
  return {
    type: "add_liquidity",
    timestamp: NOW,
    payload: { amountA: 10_000, amountB: 20_000, tokenA: "XLM", tokenB: "USDC" },
    ...overrides,
  };
}

function removeLiquidityEvent(
  overrides: Partial<PoolEvent> & { poolId: string; id: string },
): PoolEvent {
  return {
    type: "remove_liquidity",
    timestamp: NOW,
    payload: { amountA: 5_000, amountB: 10_000, tokenA: "XLM", tokenB: "USDC" },
    ...overrides,
  };
}

// ── Event indexing ────────────────────────────────────────────────────────

describe("indexEvent", () => {
  it("swap increments swapCount and accounts volume and fees in quote token", () => {
    const idx = makeIndexer();
    idx.indexEvent(swapEvent({ id: "s1", poolId: "p1" }));
    idx.indexEvent(
      swapEvent({ id: "s2", poolId: "p1", payload: { amountIn: 300, amountOut: 360, fee: 3, token_in: "XLM", token_out: "USDC" } }),
    );

    const [stats] = idx.getPoolStats("p1");
    assert.equal(stats.swapCount, 2);
    assert.equal(stats.volume24h, 960);
    assert.equal(stats.fees24h, 9.6);
  });

  it("swap records price data into history", () => {
    const idx = makeIndexer();
    idx.indexEvent(swapEvent({ id: "s1", poolId: "p1" }));

    const prices = idx.getPriceHistory("p1");
    assert.equal(prices.length, 1);
    assert.equal(prices[0].price, 1.2);
  });

  it("add_liquidity tracks reserves and prices TVL", () => {
    const idx = makeIndexer();
    idx.indexEvent(addLiquidityEvent({ id: "a1", poolId: "p1" }));

    const [stats] = idx.getPoolStats("p1");
    assert.equal(stats.reserveA, 10_000);
    assert.equal(stats.reserveB, 20_000);
    assert.equal(stats.tvl, 30_000);
  });

  it("remove_liquidity decreases tvl without going below zero", () => {
    const idx = makeIndexer();
    idx.indexEvent(addLiquidityEvent({ id: "a1", poolId: "p1" }));
    idx.indexEvent(removeLiquidityEvent({ id: "r1", poolId: "p1" }));

    let [stats] = idx.getPoolStats("p1");
    assert.equal(stats.tvl, 15_000);

    // Remove more than available; tvl should clamp to 0.
    idx.indexEvent(
      removeLiquidityEvent({
        id: "r2",
        poolId: "p1",
        payload: { amountA: 100_000, amountB: 100_000, tokenA: "XLM", tokenB: "USDC" },
      }),
    );
    [stats] = idx.getPoolStats("p1");
    assert.equal(stats.tvl, 0);
  });

  it("one-sided remove_liquidity debits only token A reserve and subtracts actual shares", () => {
    const idx = makeIndexer();
    idx.indexEvent({
      id: "a1",
      poolId: "p1",
      type: "add_liquidity",
      timestamp: NOW,
      payload: { provider: "lp1", shares: 1000, amountA: 10_000, amountB: 20_000, tokenA: "XLM", tokenB: "USDC" },
    });
    idx.indexEvent({
      id: "r1s-a",
      poolId: "p1",
      type: "remove_liquidity",
      timestamp: NOW,
      payload: { oneSided: true, provider: "lp1", shares: 400, token_out: "XLM", total_out: 3_000 },
    });

    const [stats] = idx.getPoolStats("p1");
    assert.equal(stats.reserveA, 7_000);
    assert.equal(stats.reserveB, 20_000);
    const [pos] = idx.getPositions("lp1");
    assert.equal(pos.shares, 600);
  });

  it("one-sided remove_liquidity debits only token B reserve and subtracts actual shares", () => {
    const idx = makeIndexer();
    idx.indexEvent({
      id: "a1",
      poolId: "p1",
      type: "add_liquidity",
      timestamp: NOW,
      payload: { provider: "lp1", shares: 1000, amountA: 10_000, amountB: 20_000, tokenA: "XLM", tokenB: "USDC" },
    });
    idx.indexEvent({
      id: "r1s-b",
      poolId: "p1",
      type: "remove_liquidity",
      timestamp: NOW,
      payload: { oneSided: true, provider: "lp1", shares: 250, token_out: "USDC", total_out: 5_000 },
    });

    const [stats] = idx.getPoolStats("p1");
    assert.equal(stats.reserveA, 10_000);
    assert.equal(stats.reserveB, 15_000);
    const [pos] = idx.getPositions("lp1");
    assert.equal(pos.shares, 750);
  });

  it("one-sided remove_liquidity without pool config or token order does not debit reserves", () => {
    const idx = new PoolIndexer(() => NOW);
    idx.indexEvent({
      id: "a1",
      poolId: "unconfigured",
      type: "add_liquidity",
      timestamp: NOW,
      payload: { provider: "lp1", shares: 500, amountA: 1_000, amountB: 2_000 },
    });
    idx.indexEvent({
      id: "r1s-unknown",
      poolId: "unconfigured",
      type: "remove_liquidity",
      timestamp: NOW,
      payload: { oneSided: true, provider: "lp1", shares: 200, token_out: "USDC", total_out: 400 },
    });

    const [stats] = idx.getPoolStats("unconfigured");
    assert.equal(stats.reserveA, 1_000);
    assert.equal(stats.reserveB, 2_000);
    const [pos] = idx.getPositions("lp1");
    assert.equal(pos.shares, 300);
  });

  it("backfills tokenA and tokenB from swaps on an unconfigured pool after tokenless add_liquidity", () => {
    const idx = new PoolIndexer(() => NOW);
    idx.indexEvent({
      id: "a1",
      poolId: "unconfigured-pool",
      type: "add_liquidity",
      timestamp: NOW,
      payload: { provider: "lp1", amountA: 10_000, amountB: 20_000, shares: 1_000 },
    });

    let [stats] = idx.getPoolStats("unconfigured-pool");
    assert.equal(stats.tokenA, "");
    assert.equal(stats.tokenB, "");
    assert.equal(stats.reserveA, 10_000);
    assert.equal(stats.reserveB, 20_000);

    // First swap (A -> B) backfills tokenA/tokenB and updates reserves, volume, fees, and price history.
    idx.indexEvent(
      swapEvent({
        id: "s1",
        poolId: "unconfigured-pool",
        payload: { amountIn: 500, amountOut: 600, fee: 5, token_in: "XLM", token_out: "USDC" },
      }),
    );

    [stats] = idx.getPoolStats("unconfigured-pool");
    assert.equal(stats.tokenA, "XLM");
    assert.equal(stats.tokenB, "USDC");
    assert.equal(stats.reserveA, 10_500);
    assert.equal(stats.reserveB, 19_400);
    assert.equal(stats.volume24h, 600);
    assert.equal(stats.fees24h, 6);
    assert.deepEqual(
      idx.getPriceHistory("unconfigured-pool").map((point) => point.price),
      [1.2],
    );

    // Second swap (B -> A) uses the backfilled token pair in the reverse direction.
    idx.indexEvent(
      swapEvent({
        id: "s2",
        poolId: "unconfigured-pool",
        payload: { amountIn: 600, amountOut: 500, fee: 6, token_in: "USDC", token_out: "XLM" },
      }),
    );

    [stats] = idx.getPoolStats("unconfigured-pool");
    assert.equal(stats.tokenA, "XLM");
    assert.equal(stats.tokenB, "USDC");
    assert.equal(stats.reserveA, 10_000);
    assert.equal(stats.reserveB, 20_000);
    assert.equal(stats.volume24h, 1_200);
    assert.equal(stats.fees24h, 12);
    assert.deepEqual(
      idx.getPriceHistory("unconfigured-pool").map((point) => point.price),
      [1.2, 1.2],
    );
  });

  it("does not backfill tokenA/tokenB from a swap with missing or identical tokens", () => {
    const idx = new PoolIndexer(() => NOW);
    idx.indexEvent({
      id: "a1",
      poolId: "unconfigured-pool",
      type: "add_liquidity",
      timestamp: NOW,
      payload: { provider: "lp1", amountA: 1_000, amountB: 2_000, shares: 100 },
    });

    idx.indexEvent(
      swapEvent({
        id: "s-same",
        poolId: "unconfigured-pool",
        payload: { amountIn: 100, amountOut: 100, fee: 1, token_in: "XLM", token_out: "XLM" },
      }),
    );
    idx.indexEvent(
      swapEvent({
        id: "s-missing",
        poolId: "unconfigured-pool",
        payload: { amountIn: 100, amountOut: 100, fee: 1, token_in: "XLM" },
      }),
    );

    const [stats] = idx.getPoolStats("unconfigured-pool");
    assert.equal(stats.tokenA, "");
    assert.equal(stats.tokenB, "");
    assert.equal(stats.volume24h, 0);
    assert.equal(idx.getPriceHistory("unconfigured-pool").length, 0);
  });

  it("keeps configured poolConfigs tokenA/tokenB precedence over event payloads", () => {
    const idx = makeIndexer();
    idx.indexEvent({
      id: "a1",
      poolId: "p1",
      type: "add_liquidity",
      timestamp: NOW,
      payload: { provider: "lp1", amountA: 10_000, amountB: 20_000, shares: 1_000 },
    });
    idx.indexEvent(
      swapEvent({
        id: "s1",
        poolId: "p1",
        payload: { amountIn: 600, amountOut: 500, fee: 6, token_in: "USDC", token_out: "XLM" },
      }),
    );

    const [stats] = idx.getPoolStats("p1");
    assert.equal(stats.tokenA, "XLM");
    assert.equal(stats.tokenB, "USDC");
    assert.equal(stats.reserveA, 9_500);
    assert.equal(stats.reserveB, 20_600);
    assert.equal(stats.volume24h, 600);
    assert.equal(stats.fees24h, 6);
  });
});

// ── Retention pruning ────────────────────────────────────────────────────

describe("retention pruning", () => {
  it("drops events older than RETENTION_MS", () => {
    const idx = makeIndexer();

    idx.indexEvent(swapEvent({ id: "fresh", poolId: "p1", timestamp: NOW }));
    idx.indexEvent(
      swapEvent({ id: "old", poolId: "p1", timestamp: at(-RETENTION_SECONDS - 1) }),
    );

    const events = idx.getEvents("p1");
    assert.equal(events.length, 1);
    assert.equal(events[0].id, "fresh");
  });

  it("prunes stale price history on the next indexEvent", () => {
    const idx = makeIndexer();

    idx.recordPrice({ poolId: "p1", timestamp: at(-RETENTION_SECONDS - 1), price: 1, feeBps: 30 });
    // Indexing a new event triggers pruneOldData.
    idx.indexEvent(swapEvent({ id: "trigger", poolId: "p1", timestamp: NOW }));

    const prices = idx.getPriceHistory("p1");
    // The stale price point should have been removed; only the one from the swap remains.
    assert.ok(prices.length <= 1, "old price point should be pruned");
  });
});

// ── Health alert generation ──────────────────────────────────────────────

describe("health alerts", () => {
  it("fires a HealthAlert when a metric crosses its threshold", () => {
    const idx = makeIndexer();

    idx.setAlertConfig({
      poolId: "p1",
      metric: "volume24h",
      thresholdValue: 100,
    });

    idx.indexEvent(
      swapEvent({ id: "s1", poolId: "p1", payload: { amountIn: 500, amountOut: 600, fee: 5, token_in: "XLM", token_out: "USDC" } }),
    );

    const health = idx.getPoolHealth("p1");
    assert.ok(health, "pool health should exist");
    assert.equal(health.alertsFired.length, 1);
    assert.equal(health.alertsFired[0].metric, "volume24h");
    assert.equal(health.alertsFired[0].threshold, 100);
    assert.equal(health.alertsFired[0].currentValue, 600);
  });

  it("does not fire when the metric stays below the threshold", () => {
    const idx = makeIndexer();

    idx.setAlertConfig({
      poolId: "p1",
      metric: "volume24h",
      thresholdValue: 10_000,
    });

    idx.indexEvent(
      swapEvent({ id: "s1", poolId: "p1", payload: { amountIn: 500, fee: 5, price: 1.2, tokenA: "XLM", tokenB: "USDC" } }),
    );

    const health = idx.getPoolHealth("p1");
    assert.equal(health!.alertsFired.length, 0);
  });

  it("normalizes a missing or null comparison to \"above\"", () => {
    const idx = makeIndexer();
    const stored = idx.setAlertConfig({ poolId: "p1", metric: "tvl", thresholdValue: 500 });
    assert.equal(stored.comparison, "above");
    idx.setAlertConfig({
      poolId: "p1", metric: "volume24h", comparison: null, thresholdValue: 10,
    } as unknown as AlertConfig);
    const comparisons = idx.getAlertConfigs("p1").map((config) => config.comparison);
    assert.deepEqual(comparisons, ["above", "above"]);
  });

  it("rejects a comparison other than \"above\" or \"below\"", () => {
    const idx = makeIndexer();
    assert.throws(
      () => idx.setAlertConfig({
        poolId: "p1", metric: "tvl", comparison: "sideways", thresholdValue: 500,
      } as unknown as AlertConfig),
      InvalidComparisonError,
    );
    assert.deepEqual(idx.getAlertConfigs(), []);
  });

  it("fires TVL alerts only in their configured comparison direction", () => {
    const below = makeIndexer();
    below.setAlertConfig({ poolId: "p1", metric: "tvl", comparison: "below", thresholdValue: 500 });
    below.indexEvent(addLiquidityEvent({
      id: "below-tvl", poolId: "p1", payload: { amountA: 1000, amountB: 1000 },
    }));
    assert.equal(below.getPoolHealth("p1")!.alertsFired.length, 0);

    const belowThreshold = makeIndexer();
    belowThreshold.setAlertConfig({
      poolId: "p1", metric: "tvl", comparison: "below", thresholdValue: 500,
    });
    belowThreshold.indexEvent(addLiquidityEvent({
      id: "below-tvl-trigger", poolId: "p1", payload: { amountA: 100, amountB: 100 },
    }));
    assert.equal(belowThreshold.getPoolHealth("p1")!.alertsFired.length, 1);

    const above = makeIndexer();
    above.setAlertConfig({ poolId: "p1", metric: "tvl", comparison: "above", thresholdValue: 500 });
    above.indexEvent(addLiquidityEvent({
      id: "above-tvl", poolId: "p1", payload: { amountA: 1000, amountB: 1000 },
    }));
    assert.equal(above.getPoolHealth("p1")!.alertsFired.length, 1);
  });

  it("fires volume alerts only in their configured comparison direction", () => {
    const above = makeIndexer();
    above.setAlertConfig({ poolId: "p1", metric: "volume24h", comparison: "above", thresholdValue: 500 });
    above.indexEvent(swapEvent({ id: "above-volume", poolId: "p1" }));
    assert.equal(above.getPoolHealth("p1")!.alertsFired.length, 1);

    const below = makeIndexer();
    below.setAlertConfig({ poolId: "p1", metric: "volume24h", comparison: "below", thresholdValue: 1000 });
    below.indexEvent(swapEvent({ id: "below-volume", poolId: "p1" }));
    assert.equal(below.getPoolHealth("p1")!.alertsFired.length, 1);
  });

  it("fires price-deviation alerts only in their configured comparison direction", () => {
    const above = makeIndexer();
    above.setAlertConfig({
      poolId: "p1", metric: "price_deviation", comparison: "above", thresholdBps: 1000,
    });
    above.indexEvent(swapEvent({ id: "above-dev-1", poolId: "p1" }));
    above.indexEvent(swapEvent({
      id: "above-dev-2", poolId: "p1",
      payload: { amountIn: 500, amountOut: 1000, fee: 5, token_in: "XLM", token_out: "USDC" },
    }));
    assert.equal(above.getPoolHealth("p1")!.alertsFired.length, 1);

    // The first swap has no price history, so its deviation is 0 and any
    // "below" config fires on it — that is the crossing (#1372). The second
    // swap (2500 bps) is still below 3000, so it must not notify again; a
    // swap that leaves the breach re-arms the alert for the next return
    // below the threshold.
    const below = makeIndexer();
    below.setAlertConfig({ poolId: "p1", metric: "price_deviation", comparison: "below", thresholdBps: 3000 });
    below.indexEvent(swapEvent({ id: "below-dev-1", poolId: "p1" }));
    below.indexEvent(swapEvent({
      id: "below-dev-2", poolId: "p1",
      payload: { amountIn: 500, amountOut: 1000, fee: 5, token_in: "XLM", token_out: "USDC" },
    }));
    assert.equal(
      below.getPoolHealth("p1")!.alertsFired.length, 1,
      "staying below the threshold does not re-notify",
    );
    below.indexEvent(swapEvent({
      id: "below-dev-3", poolId: "p1",
      payload: { amountIn: 500, amountOut: 2000, fee: 5, token_in: "XLM", token_out: "USDC" },
    }));
    assert.equal(
      below.getPoolHealth("p1")!.alertsFired.length, 1,
      "leaving the breach does not notify",
    );
    below.indexEvent(swapEvent({
      id: "below-dev-4", poolId: "p1",
      payload: { amountIn: 500, amountOut: 1000, fee: 5, token_in: "XLM", token_out: "USDC" },
    }));
    assert.equal(
      below.getPoolHealth("p1")!.alertsFired.length, 2,
      "returning below the threshold notifies again",
    );
  });

  it("does not fire a TVL alert while TVL is null", () => {
    const idx = new PoolIndexer(() => NOW);
    idx.setAlertConfig({ poolId: "p1", metric: "tvl", comparison: "below", thresholdValue: 500 });
    idx.indexEvent(addLiquidityEvent({ id: "null-tvl-alert", poolId: "p1" }));
    assert.equal(idx.getPoolStats("p1")[0].tvl, null);
    assert.equal(idx.getPoolHealth("p1")!.alertsFired.length, 0);
  });
});

// ── Repeat-fire suppression (notify on crossing, not per event) ──────────

describe("alert repeat-fire suppression", () => {
  it("fires exactly one alert across 10 consecutive over-threshold events", () => {
    const idx = makeIndexer();
    idx.setAlertConfig({ poolId: "p1", metric: "volume24h", thresholdValue: 100 });

    let emitted = 0;
    for (let i = 0; i < 10; i += 1) {
      emitted += idx.indexEvent(swapEvent({ id: `over-${i}`, poolId: "p1" })).alerts.length;
    }

    assert.equal(emitted, 1, "only the threshold crossing notifies");
    assert.equal(idx.getPoolHealth("p1")!.alertsFired.length, 1);
  });

  it("re-arms after a dip below the threshold and fires again on the next rise", () => {
    const idx = makeIndexer();
    idx.setAlertConfig({ poolId: "p1", metric: "tvl", thresholdValue: 10_000 });

    // Cross upward: tvl 20_000 > 10_000.
    assert.equal(
      idx.indexEvent(addLiquidityEvent({
        id: "t1", poolId: "p1",
        payload: { amountA: 10_000, amountB: 10_000, tokenA: "XLM", tokenB: "USDC" },
      })).alerts.length,
      1,
    );
    // Still over threshold (tvl 30_000): no repeat notification.
    assert.equal(
      idx.indexEvent(addLiquidityEvent({
        id: "t2", poolId: "p1",
        payload: { amountA: 5_000, amountB: 5_000, tokenA: "XLM", tokenB: "USDC" },
      })).alerts.length,
      0,
    );
    // Dip below the threshold: remove the liquidity (tvl clamps to 0).
    assert.equal(
      idx.indexEvent(removeLiquidityEvent({
        id: "t3", poolId: "p1",
        payload: { amountA: 28_000, amountB: 28_000, tokenA: "XLM", tokenB: "USDC" },
      })).alerts.length,
      0,
    );
    assert.ok((idx.getPoolStats("p1")[0].tvl ?? 0) <= 10_000, "tvl should be back under the threshold");

    // Rise again: the fresh crossing notifies a second time.
    assert.equal(
      idx.indexEvent(addLiquidityEvent({
        id: "t4", poolId: "p1",
        payload: { amountA: 10_000, amountB: 10_000, tokenA: "XLM", tokenB: "USDC" },
      })).alerts.length,
      1,
    );
    assert.equal(idx.getPoolHealth("p1")!.alertsFired.length, 2);
  });

  it("applies crossing suppression to the \"below\" comparison direction", () => {
    const idx = makeIndexer();
    idx.setAlertConfig({ poolId: "p1", metric: "tvl", comparison: "below", thresholdValue: 500 });

    // tvl 200 < 500: crossing below notifies.
    assert.equal(
      idx.indexEvent(addLiquidityEvent({
        id: "d1", poolId: "p1",
        payload: { amountA: 100, amountB: 100, tokenA: "XLM", tokenB: "USDC" },
      })).alerts.length,
      1,
    );
    // tvl 400 still below 500: suppressed.
    assert.equal(
      idx.indexEvent(addLiquidityEvent({
        id: "d2", poolId: "p1",
        payload: { amountA: 100, amountB: 100, tokenA: "XLM", tokenB: "USDC" },
      })).alerts.length,
      0,
    );
    // tvl 2_400 >= 500: leaves the breach and re-arms (no notification).
    assert.equal(
      idx.indexEvent(addLiquidityEvent({
        id: "d3", poolId: "p1",
        payload: { amountA: 1_000, amountB: 1_000, tokenA: "XLM", tokenB: "USDC" },
      })).alerts.length,
      0,
    );
    // tvl 0 < 500 again: fresh crossing below notifies a second time.
    assert.equal(
      idx.indexEvent(removeLiquidityEvent({
        id: "d4", poolId: "p1",
        payload: { amountA: 2_000, amountB: 2_000, tokenA: "XLM", tokenB: "USDC" },
      })).alerts.length,
      1,
    );
    assert.equal(idx.getPoolHealth("p1")!.alertsFired.length, 2);
  });

  it("re-arms when the comparison or threshold changes while the alert has fired", () => {
    const idx = new PoolIndexer(() => NOW, {
      p1: { tokenA: "XLM", tokenB: "USDC", tokenPrices: { XLM: 1, USDC: 1 } },
    });
    idx.setAlertConfig({ poolId: "p1", metric: "volume24h", thresholdValue: 100 });
    assert.equal(idx.indexEvent(swapEvent({ id: "r1", poolId: "p1" })).alerts.length, 1);
    assert.equal(idx.indexEvent(swapEvent({ id: "r2", poolId: "p1" })).alerts.length, 0);

    // Same metric, new direction: volume is below 1_000_000, so the new alert is
    // already in breach and must notify instead of inheriting the old fired state.
    idx.setAlertConfig({
      poolId: "p1", metric: "volume24h", comparison: "below", thresholdValue: 1_000_000,
    });
    assert.equal(
      idx.indexEvent(swapEvent({ id: "r3", poolId: "p1" })).alerts.length,
      1,
      "a new comparison starts armed",
    );

    // New threshold, same direction: also a fresh alert.
    idx.setAlertConfig({
      poolId: "p1", metric: "volume24h", comparison: "below", thresholdValue: 2_000_000,
    });
    assert.equal(
      idx.indexEvent(swapEvent({ id: "r4", poolId: "p1" })).alerts.length,
      1,
      "a new threshold starts armed",
    );

    // Re-saving an identical config keeps the fired state.
    idx.setAlertConfig({
      poolId: "p1", metric: "volume24h", comparison: "below", thresholdValue: 2_000_000,
    });
    assert.equal(idx.indexEvent(swapEvent({ id: "r5", poolId: "p1" })).alerts.length, 0);
  });

  it("treats an explicit null cooldownSeconds as no cooldown", () => {
    const idx = new PoolIndexer(() => NOW);
    const stored = idx.setAlertConfig({
      poolId: "p1",
      metric: "volume24h",
      thresholdValue: 100,
      cooldownSeconds: null as unknown as number,
    });
    assert.equal("cooldownSeconds" in stored, false);
  });

  it("re-notifies after cooldownSeconds while the metric stays over threshold", () => {
    let now = NOW;
    const idx = new PoolIndexer(() => now, {
      p1: { tokenA: "XLM", tokenB: "USDC", tokenPrices: { XLM: 1, USDC: 1 } },
    });
    idx.setAlertConfig({
      poolId: "p1", metric: "volume24h", thresholdValue: 100, cooldownSeconds: 3600,
    });

    // Crossing notifies immediately.
    assert.equal(idx.indexEvent(swapEvent({ id: "c1", poolId: "p1", timestamp: now })).alerts.length, 1);
    // Inside the cooldown window: suppressed even though still over threshold.
    now = at(60);
    assert.equal(
      idx.indexEvent(swapEvent({ id: "c2", poolId: "p1", timestamp: now })).alerts.length,
      0,
      "still inside the cooldown window",
    );
    now = at(3599);
    assert.equal(
      idx.indexEvent(swapEvent({ id: "c3", poolId: "p1", timestamp: now })).alerts.length,
      0,
      "one second short of the window",
    );
    // Window elapsed: re-notify without a dip.
    now = at(3600);
    assert.equal(
      idx.indexEvent(swapEvent({ id: "c4", poolId: "p1", timestamp: now })).alerts.length,
      1,
      "elapsed cooldown re-notifies",
    );
    assert.equal(idx.getPoolHealth("p1")!.alertsFired.length, 2);
    // Re-enters the window after the re-notify.
    now = at(3660);
    assert.equal(
      idx.indexEvent(swapEvent({ id: "c5", poolId: "p1", timestamp: now })).alerts.length,
      0,
      "cooldown restarts after each notification",
    );
  });

  it("does not re-spam the same incident after a restart (persisted last-fired marker)", async () => {
    const store = new MemoryStore();
    const now = NOW;
    const poolConfigs = { p1: { tokenA: "XLM", tokenB: "USDC", tokenPrices: { XLM: 1, USDC: 1 } } };
    const config = { poolId: "p1", metric: "volume24h" as const, thresholdValue: 100 };

    const before = new PoolIndexer(() => now, poolConfigs);
    before.setAlertConfig(config);
    await store.setAlertConfig(config);
    for (let i = 0; i < 3; i += 1) {
      const event = {
        ...swapEvent({ id: `pre-${i}`, poolId: "p1", timestamp: now }),
        ledger: i + 1, txHash: `tx-${i}`, eventIndex: 0,
      };
      const update = before.indexEvent(event);
      await store.appendEvent(event);
      for (const alert of update.alerts) await store.recordAlert(alert);
    }
    assert.equal((await store.getFiredAlerts()).length, 1, "the crossing was persisted");

    const after = new PoolIndexer(() => now, poolConfigs);
    await after.rebuild(store);
    assert.equal(after.getPoolHealth("p1")!.alertsFired.length, 1, "history restored from the store");

    const next = after.indexEvent(swapEvent({ id: "post-restart", poolId: "p1", timestamp: now }));
    assert.equal(next.alerts.length, 0, "an ongoing incident must not notify again after restart");
    assert.equal(after.getPoolHealth("p1")!.alertsFired.length, 1);
  });

  it("rejects a negative or non-finite cooldownSeconds", () => {
    const idx = makeIndexer();
    assert.throws(
      () => idx.setAlertConfig({ poolId: "p1", metric: "tvl", thresholdValue: 10, cooldownSeconds: -1 }),
      InvalidThresholdError,
    );
    assert.throws(
      () => idx.setAlertConfig({ poolId: "p1", metric: "tvl", thresholdValue: 10, cooldownSeconds: Number.NaN }),
      InvalidThresholdError,
    );
    assert.deepEqual(idx.getAlertConfigs("p1"), []);
  });
});

describe("analytics correctness", () => {
  it("keeps reciprocal swap directions at the same canonical price", () => {
    const idx = makeIndexer();
    idx.indexEvent(swapEvent({ id: "ab", poolId: "p1" }));
    idx.indexEvent(swapEvent({
      id: "ba",
      poolId: "p1",
      payload: { amountIn: 600, amountOut: 500, fee: 6, token_in: "USDC", token_out: "XLM" },
    }));
    assert.deepEqual(idx.getPriceHistory("p1").map((point) => point.price), [1.2, 1.2]);
    assert.equal(idx.getPoolStats("p1")[0].priceDeviationBps, 0);
  });

  it("returns null TVL without a configured price source", () => {
    const idx = new PoolIndexer(() => NOW);
    idx.indexEvent(addLiquidityEvent({ id: "a1", poolId: "unpriced" }));
    assert.equal(idx.getPoolStats("unpriced")[0].tvl, null);
  });

  it("does not apply the same event key twice", () => {
    const idx = makeIndexer();
    const event = swapEvent({ id: "same", poolId: "p1", ledger: 9, txHash: "tx", eventIndex: 1 });
    idx.indexEvent(event);
    idx.indexEvent({ ...event, id: "different-rpc-id" });
    assert.equal(idx.getPoolStats("p1")[0].swapCount, 1);
  });

  it("drops swap volume and fees after the trailing 24-hour window", () => {
    let now = NOW;
    const idx = new PoolIndexer(() => now, {
      p1: { tokenA: "XLM", tokenB: "USDC" },
    });
    idx.indexEvent(swapEvent({ id: "old", poolId: "p1", timestamp: at(-23 * 60 * 60) }));
    assert.equal(idx.getPoolStats("p1")[0].volume24h, 600);
    now = at(2 * 60 * 60);
    assert.equal(idx.getPoolStats("p1")[0].volume24h, 0);
    assert.equal(idx.getPoolStats("p1")[0].fees24h, 0);
  });

  it("derives AMM and concentrated-liquidity positions", () => {
    const idx = makeIndexer();
    idx.indexEvent(addLiquidityEvent({
      id: "lp", poolId: "p1", payload: { amountA: 10, amountB: 20, shares: 5, provider: "alice" },
    }));
    idx.indexEvent({
      id: "cl", poolId: "p1", type: "mint_pos", timestamp: NOW,
      payload: { amountA: 4, amountB: 8, liquidity: 9, owner: "bob", lowerTick: -10, upperTick: 10 },
    });
    const positions = idx.getPositions();
    assert.equal(positions.find((position) => position.owner === "alice")?.shares, 5);
    assert.equal(positions.find((position) => position.owner === "bob")?.lowerTick, -10);
  });

  it("indexes mint_1t liquidity for the owner's tick range", () => {
    const idx = makeIndexer();
    idx.indexEvent({
      id: "single-token-mint", poolId: "p1", type: "mint_1t", timestamp: NOW,
      payload: {
        owner: "alice", lowerTick: -10, upperTick: 10, liquidity: 15, amountUsed: 20, dust: 2,
      },
    });

    const position = idx.getPositions("alice")[0];
    assert.equal(position.shares, 15);
    assert.equal(position.lowerTick, -10);
    assert.equal(position.upperTick, 10);
    // The event does not identify the deposited token, so amountUsed must not
    // be credited to either reserve.
    const stats = idx.getPoolStats("p1")[0];
    assert.equal(stats.reserveA, 0);
    assert.equal(stats.reserveB, 0);
  });

  it("applies positive mod_pos liquidity and reserve deltas", () => {
    const idx = makeIndexer();
    idx.indexEvent({
      id: "modify-increase", poolId: "p1", type: "mod_pos", timestamp: NOW,
      payload: {
        owner: "alice", lowerTick: -10, upperTick: 10,
        liquidityDelta: 25, amountA: 4, amountB: 8,
      },
    });

    assert.equal(idx.getPositions("alice")[0].shares, 25);
    assert.equal(idx.getPoolStats("p1")[0].reserveA, 4);
    assert.equal(idx.getPoolStats("p1")[0].reserveB, 8);
  });

  it("applies negative mod_pos liquidity and reserve deltas", () => {
    const idx = makeIndexer();
    idx.indexEvent({
      id: "position-mint", poolId: "p1", type: "mint_pos", timestamp: NOW,
      payload: {
        owner: "alice", lowerTick: -10, upperTick: 10, liquidity: 100, amountA: 10, amountB: 20,
      },
    });
    idx.indexEvent({
      id: "modify-decrease", poolId: "p1", type: "mod_pos", timestamp: NOW,
      payload: {
        owner: "alice", lowerTick: -10, upperTick: 10,
        liquidityDelta: -30, amountA: 3, amountB: 6,
      },
    });

    assert.equal(idx.getPositions("alice")[0].shares, 70);
    assert.equal(idx.getPoolStats("p1")[0].reserveA, 7);
    assert.equal(idx.getPoolStats("p1")[0].reserveB, 14);
  });

  it("surfaces when the pool fee came from the explicit default", () => {
    const idx = new PoolIndexer(() => NOW, { p1: { tokenA: "XLM", tokenB: "USDC" } });
    idx.indexEvent(swapEvent({ id: "fee", poolId: "p1" }));
    assert.equal(idx.getPoolStats("p1")[0].feeBpsSource, "default");
    assert.equal(idx.getPriceHistory("p1")[0].feeBpsSource, "default");
  });
});

// ── Alert config validation ──────────────────────────────────────────────

describe("alert config validation", () => {
  it("rejects an unrecognized metric", () => {
    const idx = makeIndexer();
    assert.throws(
      () =>
        idx.setAlertConfig({
          poolId: "pool-a",
          metric: "not_a_real_metric" as never,
          thresholdValue: 10,
        }),
      InvalidMetricError,
    );
    assert.deepEqual(idx.getAlertConfigs("pool-a"), []);
  });

  it("rejects a negative threshold", () => {
    const idx = makeIndexer();
    assert.throws(
      () =>
        idx.setAlertConfig({
          poolId: "pool-a",
          metric: "tvl",
          thresholdValue: -5,
        }),
      InvalidThresholdError,
    );
    assert.deepEqual(idx.getAlertConfigs("pool-a"), []);
  });

  it("accepts each valid metric and getAlertConfigs returns it", () => {
    const idx = makeIndexer();
    idx.setAlertConfig({ poolId: "pool-a", metric: "price_deviation", thresholdBps: 100 });
    idx.setAlertConfig({ poolId: "pool-a", metric: "tvl", thresholdValue: 500 });
    idx.setAlertConfig({ poolId: "pool-a", metric: "volume24h", thresholdValue: 1000 });

    const configs = idx.getAlertConfigs("pool-a");
    assert.equal(configs.length, 3);
    assert.ok(configs.some((c) => c.metric === "price_deviation" && c.thresholdBps === 100));
    assert.ok(configs.some((c) => c.metric === "tvl" && c.thresholdValue === 500));
    assert.ok(configs.some((c) => c.metric === "volume24h" && c.thresholdValue === 1000));
  });

  it("requires the correct threshold field for the given metric", () => {
    const idx = makeIndexer();
    assert.throws(
      () => idx.setAlertConfig({ poolId: "pool-a", metric: "price_deviation" }),
      InvalidThresholdError,
    );
    assert.throws(
      () => idx.setAlertConfig({ poolId: "pool-a", metric: "tvl" }),
      InvalidThresholdError,
    );
  });
});

// ── TWAL ─────────────────────────────────────────────────────────────────

describe("getTwal", () => {
  it("returns null when there is no price history in the window", () => {
    const idx = makeIndexer();
    assert.equal(idx.getTwal("pool-x", 3600), null);
  });

  it("returns a time-weighted value that differs from the naive mean for unevenly spaced points", () => {
    const idx = makeIndexer();
    // Price held at 1.0 for a long stretch, then briefly spikes to 2.0 just before "now".
    idx.recordPrice({ poolId: "pool-x", timestamp: at(-3000), price: 1.0, feeBps: 30 });
    idx.recordPrice({ poolId: "pool-x", timestamp: at(-100), price: 2.0, feeBps: 30 });

    const twal = idx.getTwal("pool-x", 3600);
    const naiveMean = (1.0 + 2.0) / 2;

    assert.notEqual(twal, null);
    assert.notEqual(twal, naiveMean);
    // The 1.0 price dominates the window (2900s vs 100s), so twal should be close to 1.0.
    assert.ok(twal! < naiveMean);
  });

  it("ignores price points outside the requested window", () => {
    const idx = makeIndexer();
    idx.recordPrice({ poolId: "pool-x", timestamp: at(-7200), price: 5.0, feeBps: 30 });
    idx.recordPrice({ poolId: "pool-x", timestamp: at(-10), price: 1.0, feeBps: 30 });

    const twal = idx.getTwal("pool-x", 60);
    assert.equal(twal, 1.0);
  });

  it("is scoped to the given poolId", () => {
    const idx = makeIndexer();
    idx.recordPrice({ poolId: "pool-a", timestamp: at(-10), price: 1.0, feeBps: 30 });
    assert.equal(idx.getTwal("pool-b", 3600), null);
  });
});

// ── getEvents / positions ────────────────────────────────────────────────

describe("getEvents", () => {
  it("returns events in reverse chronological order with a limit", () => {
    const idx = makeIndexer();
    idx.indexEvent(swapEvent({ id: "e1", poolId: "p1", timestamp: at(-3000) }));
    idx.indexEvent(swapEvent({ id: "e2", poolId: "p1", timestamp: at(-2000) }));
    idx.indexEvent(swapEvent({ id: "e3", poolId: "p1", timestamp: at(-1000) }));

    const last2 = idx.getEvents("p1", 2);
    assert.equal(last2.length, 2);
    assert.equal(last2[0].id, "e3");
    assert.equal(last2[1].id, "e2");
  });

  it("rejects zero, negative, and oversized limits", () => {
    const idx = makeIndexer();
    for (const limit of [0, -1, MAX_POOL_EVENTS_LIMIT + 1]) {
      assert.throws(() => idx.getEvents("p1", limit), /limit must be an integer between 1 and 1000/);
    }
  });
});

describe("positions", () => {
  it("upserts and queries positions by owner", () => {
    const idx = makeIndexer();
    idx.upsertPosition({ id: "pos1", poolId: "p1", owner: "alice", shares: 100, valueUsd: 500 });
    idx.upsertPosition({ id: "pos2", poolId: "p1", owner: "bob", shares: 200, valueUsd: 1000 });

    assert.equal(idx.getPositions().length, 2);
    const alicePos = idx.getPositions("alice");
    assert.equal(alicePos.length, 1);
    assert.equal(alicePos[0].shares, 100);
  });
});

describe("demo data", () => {
  it("is opt-in and remains disabled in production", () => {
    const previousSeed = process.env.SEED_DEMO_DATA;
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      delete process.env.SEED_DEMO_DATA;
      const disabled = makeIndexer();
      seedDemoData(disabled);
      assert.equal(disabled.getEvents().length, 0);

      process.env.SEED_DEMO_DATA = "true";
      process.env.NODE_ENV = "production";
      const production = makeIndexer();
      seedDemoData(production);
      assert.equal(production.getEvents().length, 0);
    } finally {
      if (previousSeed === undefined) delete process.env.SEED_DEMO_DATA;
      else process.env.SEED_DEMO_DATA = previousSeed;
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });
});
