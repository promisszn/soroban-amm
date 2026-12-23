import { asSeconds, systemClock, type Clock, type Seconds } from "./time.js";
import type {
  AlertConfig as StoredAlertConfig,
  AnalyticsStore,
  HealthAlert,
  PoolEvent as StoredPoolEvent,
  PoolEventType,
  PoolStats,
  Position,
  PricePoint,
} from "./store/interface.js";

export const RETENTION_SECONDS = 30 * 24 * 60 * 60;
export const MAX_POOL_EVENTS_LIMIT = 1000;
const ROLLING_WINDOW_SECONDS = 24 * 60 * 60;
const PRICE_DEVIATION_WINDOW_SECONDS = 60 * 60;
const DEFAULT_FEE_BPS = 30;

export type PoolEvent = Omit<StoredPoolEvent, "ledger" | "txHash" | "eventIndex"> &
  Partial<Pick<StoredPoolEvent, "ledger" | "txHash" | "eventIndex">>;
export type { PoolEventType, PoolStats, Position, PricePoint, HealthAlert };

export function validatePoolEventsLimit(limit: number): number {
  if (!Number.isInteger(limit) || limit <= 0 || limit > MAX_POOL_EVENTS_LIMIT) {
    throw new RangeError(
      `limit must be an integer between 1 and ${MAX_POOL_EVENTS_LIMIT}`,
    );
  }
  return limit;
}

export interface PoolConfig {
  tokenA: string;
  tokenB: string;
  feeBps?: number;
  tokenPrices?: Record<string, number>;
}

export const VALID_ALERT_METRICS = ["price_deviation", "tvl", "volume24h"] as const;
export type AlertMetric = (typeof VALID_ALERT_METRICS)[number];

export interface AlertConfig {
  poolId: string;
  metric: AlertMetric;
  comparison?: "above" | "below";
  thresholdBps?: number;
  thresholdValue?: number;
  /**
   * Optional re-notify window in seconds. Without it the alert notifies only
   * on a threshold crossing (and re-arms after the metric returns to the safe
   * side of the threshold). With it, a metric that remains on the breach side
   * notifies again once this many seconds have elapsed since the last fire.
   * Must be >= 0.
   */
  cooldownSeconds?: number;
}

/**
 * Per-(pool, metric) firing state.
 *
 * `armed` means the metric was last seen on the safe side of its threshold
 * (per `comparison`), so the next event on the breach side is a fresh
 * crossing and must notify. After firing the state stays disarmed until the
 * metric returns to the safe side — that is what stops a pool sitting on the
 * breach side from recording one alert per event. `lastFiredAt` drives the
 * optional cooldown and is rehydrated from the persisted fired-alert history
 * on rebuild so a restart cannot re-spam an incident.
 */
interface AlertState {
  armed: boolean;
  lastFiredAt: Seconds | null;
}

export interface PoolHealth {
  poolId: string;
  healthScore: number;
  tvlScore: number;
  volumeScore: number;
  feeEfficiencyScore: number;
  priceDeviationBps: number;
  status: "healthy" | "warning" | "critical";
  alertsFired: HealthAlert[];
}

export interface IndexUpdate {
  inserted: boolean;
  stats?: PoolStats;
  price?: PricePoint;
  positions: Position[];
  alerts: HealthAlert[];
}

interface RollingAmount {
  timestamp: Seconds;
  volume: number;
  fee: number;
}

export class InvalidMetricError extends Error {
  constructor(metric: string) {
    super(`Invalid alert metric "${metric}". Must be one of: ${VALID_ALERT_METRICS.join(", ")}`);
    this.name = "InvalidMetricError";
  }
}

export class InvalidThresholdError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidThresholdError";
  }
}

export class InvalidComparisonError extends Error {
  constructor(comparison: string) {
    super(`Invalid alert comparison "${comparison}". Must be "above" or "below"`);
    this.name = "InvalidComparisonError";
  }
}

function isValidMetric(metric: string): metric is AlertMetric {
  return (VALID_ALERT_METRICS as readonly string[]).includes(metric);
}

function isValidComparison(comparison: string): comparison is "above" | "below" {
  return comparison === "above" || comparison === "below";
}

function toStr(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return value.toString();
  }
  return (value as { toString(): string }).toString();
}

function toNumber(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export class PoolIndexer {
  private stats = new Map<string, PoolStats>();
  private events: PoolEvent[] = [];
  private eventKeys = new Set<string>();
  private positions = new Map<string, Position>();
  private priceHistory: PricePoint[] = [];
  private rolling = new Map<string, RollingAmount[]>();
  private alertConfigs = new Map<string, AlertConfig>();
  private firedAlerts: HealthAlert[] = [];
  private alertStates = new Map<string, AlertState>();

  constructor(
    private readonly clock: Clock = systemClock,
    private readonly poolConfigs: Record<string, PoolConfig> = {},
  ) {}

  async rebuild(store: AnalyticsStore): Promise<void> {
    this.resetComputedState();
    for (const config of await store.getAlertConfigs()) {
      this.setAlertConfig(config as AlertConfig);
    }
    this.firedAlerts = await store.getFiredAlerts(undefined, 1000);
    this.seedAlertStates();
    const events = await store.getEventsSince(asSeconds(this.clock() - RETENTION_SECONDS));
    for (const event of events) this.indexEvent(event, false);
  }

  /**
   * Rehydrate the per-(pool, metric) last-fired marker from persisted alert
   * history so a restart cannot re-notify for an incident that was already
   * recorded before the process went down.
   */
  private seedAlertStates(): void {
    for (const alert of this.firedAlerts) {
      const key = `${alert.poolId}:${alert.metric}`;
      const existing = this.alertStates.get(key);
      if (!existing || existing.lastFiredAt === null || alert.firedAt > existing.lastFiredAt) {
        this.alertStates.set(key, { armed: false, lastFiredAt: alert.firedAt });
      }
    }
  }

  indexEvent(event: PoolEvent, emitAlerts = true): IndexUpdate {
    const key = this.eventKey(event);
    if (this.eventKeys.has(key)) return { inserted: false, positions: [], alerts: [] };
    this.eventKeys.add(key);
    this.events.push(event);
    this.pruneOldData();
    if (!this.isAnalyticsEvent(event.type)) return { inserted: true, positions: [], alerts: [] };

    const config = this.poolConfigs[event.poolId];
    const isOneSidedRemoval = event.type === "remove_liquidity" && (
      event.payload["oneSided"] === true ||
      event.payload["total_out"] !== undefined ||
      event.payload["totalOut"] !== undefined
    );
    const tokenIn = toStr(event.payload["token_in"] ?? event.payload["tokenA"]);
    const tokenOut = isOneSidedRemoval
      ? toStr(event.payload["tokenB"])
      : toStr(event.payload["token_out"] ?? event.payload["tokenB"]);
    const existing = this.stats.get(event.poolId);
    const isSwap = event.type === "swap" || event.type === "swap_out";
    const canBackfillFromPayload = !isSwap || (Boolean(tokenIn) && Boolean(tokenOut) && tokenIn !== tokenOut);
    const tokenA = config?.tokenA || existing?.tokenA || (canBackfillFromPayload ? tokenIn : "");
    const tokenB = config?.tokenB || existing?.tokenB || (canBackfillFromPayload ? tokenOut : "");
    const feeBps = toNumber(event.payload["feeBps"] ?? config?.feeBps ?? DEFAULT_FEE_BPS);
    const feeBpsSource = (event.payload["feeBpsSource"] ?? (config?.feeBps === undefined ? "default" : "configured")) as "configured" | "default";
    const stats: PoolStats = existing ?? {
      poolId: event.poolId, tokenA, tokenB, reserveA: 0, reserveB: 0, tvl: null,
      volume24h: 0, fees24h: 0, feeBps, feeBpsSource, swapCount: 0,
      priceDeviationBps: 0, lastUpdate: event.timestamp,
    };
    if (!stats.tokenA && tokenA) stats.tokenA = tokenA;
    if (!stats.tokenB && tokenB) stats.tokenB = tokenB;
    stats.feeBps = feeBps;
    stats.feeBpsSource = feeBpsSource;
    stats.lastUpdate = event.timestamp;

    let price: PricePoint | undefined;
    const changedPositions: Position[] = [];
    if (event.type === "swap" || event.type === "swap_out") {
      const amountIn = toNumber(event.payload["amountIn"]);
      const amountOut = toNumber(event.payload["amountOut"]);
      const aToB = tokenIn === stats.tokenA && tokenOut === stats.tokenB;
      const bToA = tokenIn === stats.tokenB && tokenOut === stats.tokenA;
      if (aToB) {
        stats.reserveA += amountIn;
        stats.reserveB = Math.max(0, stats.reserveB - amountOut);
      } else if (bToA) {
        stats.reserveB += amountIn;
        stats.reserveA = Math.max(0, stats.reserveA - amountOut);
      }
      const orientedPrice = aToB && amountIn > 0 ? amountOut / amountIn
        : bToA && amountOut > 0 ? amountIn / amountOut : 0;
      const quoteVolume = aToB ? amountOut : bToA ? amountIn : 0;
      const feeInInput = toNumber(event.payload["fee"]);
      const feeInQuote = bToA ? feeInInput : aToB && orientedPrice > 0 ? feeInInput * orientedPrice : 0;
      this.rollingEntry(event.poolId, { timestamp: event.timestamp, volume: quoteVolume, fee: feeInQuote });
      stats.swapCount += 1;
      if (orientedPrice > 0) {
        price = { poolId: event.poolId, timestamp: event.timestamp, price: orientedPrice, feeBps, feeBpsSource };
        this.recordPrice(price);
        stats.priceDeviationBps = this.computePriceDeviation(event.poolId, orientedPrice);
      }
    }

    if (event.type === "add_liquidity" || event.type === "mint_pos" || event.type === "mint_1t") {
      stats.reserveA += toNumber(event.payload["amountA"] ?? event.payload["amount_a"]);
      stats.reserveB += toNumber(event.payload["amountB"] ?? event.payload["amount_b"]);
      const position = this.updatePosition(
        event,
        toNumber(event.payload["shares"] ?? event.payload["liquidity"]),
      );
      if (position) changedPositions.push(position);
    }
    if (event.type === "remove_liquidity" || event.type === "burn_pos") {
      if (isOneSidedRemoval) {
        const totalOut = toNumber(event.payload["total_out"] ?? event.payload["totalOut"]);
        const withdrawnToken = toStr(event.payload["token_out"] ?? event.payload["tokenOut"]);
        if (
          withdrawnToken !== "" &&
          stats.tokenA !== "" &&
          stats.tokenB !== "" &&
          stats.tokenA !== stats.tokenB
        ) {
          if (withdrawnToken === stats.tokenA) {
            stats.reserveA = Math.max(0, stats.reserveA - totalOut);
          } else if (withdrawnToken === stats.tokenB) {
            stats.reserveB = Math.max(0, stats.reserveB - totalOut);
          }
        }
      } else {
        stats.reserveA = Math.max(0, stats.reserveA - toNumber(event.payload["amountA"] ?? event.payload["amount_a"]));
        stats.reserveB = Math.max(0, stats.reserveB - toNumber(event.payload["amountB"] ?? event.payload["amount_b"]));
      }
      const position = this.updatePosition(
        event,
        -toNumber(event.payload["shares"] ?? event.payload["liquidity"]),
      );
      if (position) changedPositions.push(position);
    }
    if (event.type === "mod_pos") {
      const liquidityDelta = toNumber(event.payload["liquidityDelta"] ?? event.payload["liquidity_delta"]);
      const reserveDirection = liquidityDelta < 0 ? -1 : 1;
      const amountA = Math.abs(toNumber(event.payload["amountA"] ?? event.payload["amount_a"]));
      const amountB = Math.abs(toNumber(event.payload["amountB"] ?? event.payload["amount_b"]));
      stats.reserveA = Math.max(0, stats.reserveA + reserveDirection * amountA);
      stats.reserveB = Math.max(0, stats.reserveB + reserveDirection * amountB);
      const position = this.updatePosition(event, liquidityDelta);
      if (position) changedPositions.push(position);
    }

    this.applyRollingWindow(event.poolId, stats);
    stats.tvl = this.computeTvl(stats, config?.tokenPrices);
    this.stats.set(event.poolId, stats);
    this.refreshPositionValues(event.poolId, stats.tvl);
    // Always evaluate alert state (so a rebuild replay re-arms/re-fires
    // correctly), but only emit and record alerts on the live path.
    const alerts = this.checkAlerts(event.poolId, stats, emitAlerts);
    return { inserted: true, stats: { ...stats }, price, positions: changedPositions, alerts };
  }

  getPoolStats(poolId?: string): PoolStats[] {
    const all = [...this.stats.values()].map((stats) => {
      this.applyRollingWindow(stats.poolId, stats);
      return { ...stats };
    });
    return poolId ? all.filter((stats) => stats.poolId === poolId) : all;
  }

  getEvents(poolId?: string, limit = 100): PoolEvent[] {
    const validatedLimit = validatePoolEventsLimit(limit);
    const filtered = poolId ? this.events.filter((event) => event.poolId === poolId) : this.events;
    return filtered.slice(-validatedLimit).reverse();
  }

  getPositions(owner?: string): Position[] {
    const all = [...this.positions.values()];
    return owner ? all.filter((position) => position.owner === owner) : all;
  }

  upsertPosition(position: Position): void { this.positions.set(position.id, position); }
  recordPrice(point: PricePoint): void {
    this.priceHistory.push({ ...point, feeBpsSource: point.feeBpsSource ?? "default" });
  }

  getPriceHistory(poolId: string, from?: Seconds, to?: Seconds): PricePoint[] {
    return this.priceHistory.filter((point) => point.poolId === poolId &&
      (from === undefined || point.timestamp >= from) &&
      (to === undefined || point.timestamp <= to));
  }

  getTwal(poolId: string, windowSeconds: number): number | null {
    const now = this.clock();
    const points = this.getPriceHistory(poolId, asSeconds(now - windowSeconds), now).sort((a, b) => a.timestamp - b.timestamp);
    if (points.length === 0) return null;
    let weightedSum = 0;
    let totalWeight = 0;
    for (let index = 0; index < points.length; index += 1) {
      const next = index + 1 < points.length ? points[index + 1].timestamp : now;
      const weight = Math.max(0, next - points[index].timestamp);
      weightedSum += points[index].price * weight;
      totalWeight += weight;
    }
    return totalWeight === 0 ? points[points.length - 1].price : weightedSum / totalWeight;
  }

  getPoolHealth(poolId: string): PoolHealth | null {
    const stats = this.getPoolStats(poolId)[0];
    if (!stats) return null;
    const tvl = stats.tvl ?? 0;
    const tvlScore = Math.min(100, (tvl / 1_000_000) * 100);
    const volumeScore = Math.min(100, (tvl > 0 ? stats.volume24h / tvl : 0) * 500);
    const feeEfficiencyScore = Math.min(100, (tvl > 0 ? stats.fees24h / tvl : 0) * 100_000);
    const deviationPenalty = Math.min(100, stats.priceDeviationBps / 10);
    const healthScore = Math.max(0, tvlScore * 0.4 + volumeScore * 0.35 + feeEfficiencyScore * 0.25 - deviationPenalty * 0.5);
    return {
      poolId, healthScore: Math.round(healthScore * 10) / 10,
      tvlScore: Math.round(tvlScore * 10) / 10,
      volumeScore: Math.round(volumeScore * 10) / 10,
      feeEfficiencyScore: Math.round(feeEfficiencyScore * 10) / 10,
      priceDeviationBps: stats.priceDeviationBps,
      status: healthScore >= 70 ? "healthy" : healthScore >= 40 ? "warning" : "critical",
      alertsFired: this.firedAlerts.filter((alert) => alert.poolId === poolId),
    };
  }

  /** Validate an alert config without mutating the in-memory map. */
  validateAlertConfig(config: AlertConfig): AlertConfig {
    if (!isValidMetric(config.metric)) throw new InvalidMetricError(config.metric);
    const comparison = config.comparison ?? "above";
    if (!isValidComparison(comparison)) throw new InvalidComparisonError(comparison);
    const threshold = config.metric === "price_deviation" ? config.thresholdBps : config.thresholdValue;
    if (threshold === undefined || !Number.isFinite(threshold)) {
      throw new InvalidThresholdError(config.metric === "price_deviation"
        ? "thresholdBps is required for metric \"price_deviation\""
        : `thresholdValue is required for metric "${config.metric}"`);
    }
    if (threshold < 0) throw new InvalidThresholdError("Threshold must be >= 0");
    // An explicit null cooldown means "no cooldown", the same as omitting it.
    const cooldownSeconds = config.cooldownSeconds ?? undefined;
    if (
      cooldownSeconds !== undefined &&
      (!Number.isFinite(cooldownSeconds) || cooldownSeconds < 0)
    ) {
      throw new InvalidThresholdError("cooldownSeconds must be a finite number >= 0");
    }
    // AlertConfig.comparison is non-null in the GraphQL schema, so a config set
    // without one (or with an explicit null) is normalized to the default here.
    const normalized: AlertConfig = { ...config, comparison };
    if (cooldownSeconds === undefined) delete normalized.cooldownSeconds;
    return normalized;
  }

  /** Apply an already-validated config to the in-memory map. */
  applyAlertConfig(config: AlertConfig): AlertConfig {
    const key = `${config.poolId}:${config.metric}`;
    const previous = this.alertConfigs.get(key);
    // A new direction or threshold is a different alert: drop the old firing
    // state so it starts armed. Otherwise an alert that fired under the old
    // settings would stay silent under the new ones until the metric first
    // left the *new* breach zone.
    if (
      previous &&
      (previous.comparison !== config.comparison ||
        previous.thresholdBps !== config.thresholdBps ||
        previous.thresholdValue !== config.thresholdValue)
    ) {
      this.alertStates.delete(key);
    }
    this.alertConfigs.set(key, config);
    return config;
  }

  setAlertConfig(config: AlertConfig): AlertConfig {
    return this.applyAlertConfig(this.validateAlertConfig(config));
  }

  removeAlertConfig(poolId: string, metric: string): boolean {
    // Dropping the config also drops its firing state, so re-adding the
    // config later starts from a fresh (armed) alert.
    this.alertStates.delete(`${poolId}:${metric}`);
    return this.alertConfigs.delete(`${poolId}:${metric}`);
  }

  getAlertConfigs(poolId?: string): AlertConfig[] {
    const all = [...this.alertConfigs.values()];
    return poolId ? all.filter((config) => config.poolId === poolId) : all;
  }

  private eventKey(event: PoolEvent): string {
    return event.ledger !== undefined && event.txHash !== undefined && event.eventIndex !== undefined
      ? `${event.ledger}:${event.txHash}:${event.eventIndex}` : event.id;
  }

  private isAnalyticsEvent(type: PoolEventType): boolean {
    return [
      "swap", "swap_out", "add_liquidity", "remove_liquidity", "mint_pos", "burn_pos", "mod_pos", "mint_1t",
    ].includes(type);
  }

  private rollingEntry(poolId: string, entry: RollingAmount): void {
    const entries = this.rolling.get(poolId) ?? [];
    entries.push(entry);
    this.rolling.set(poolId, entries);
  }

  private applyRollingWindow(poolId: string, stats: PoolStats): void {
    const cutoff = this.clock() - ROLLING_WINDOW_SECONDS;
    const entries = (this.rolling.get(poolId) ?? []).filter((entry) => entry.timestamp >= cutoff);
    this.rolling.set(poolId, entries);
    stats.volume24h = entries.reduce((sum, entry) => sum + entry.volume, 0);
    stats.fees24h = entries.reduce((sum, entry) => sum + entry.fee, 0);
  }

  private computeTvl(stats: PoolStats, prices?: Record<string, number>): number | null {
    const priceA = prices?.[stats.tokenA];
    const priceB = prices?.[stats.tokenB];
    return priceA === undefined || priceB === undefined ? null : stats.reserveA * priceA + stats.reserveB * priceB;
  }

  private updatePosition(event: PoolEvent, liquidityDelta: number): Position | null {
    const owner = toStr(event.payload["provider"] ?? event.payload["owner"]);
    if (!owner) return null;
    const lowerTick = event.payload["lowerTick"] ?? event.payload["tick_lower"];
    const upperTick = event.payload["upperTick"] ?? event.payload["tick_upper"];
    const suffix = lowerTick === undefined ? "lp" : `${toNumber(lowerTick)}:${toNumber(upperTick)}`;
    const id = `${event.poolId}:${owner}:${suffix}`;
    const current = this.positions.get(id);
    const shares = Math.max(0, (current?.shares ?? 0) + liquidityDelta);
    const position: Position = {
      id, poolId: event.poolId, owner, shares, valueUsd: current?.valueUsd ?? null,
      lowerTick: lowerTick === undefined ? undefined : toNumber(lowerTick),
      upperTick: upperTick === undefined ? undefined : toNumber(upperTick),
    };
    this.positions.set(id, position);
    return position;
  }

  private refreshPositionValues(poolId: string, tvl: number | null): void {
    const positions = [...this.positions.values()].filter((position) => position.poolId === poolId);
    const totalShares = positions.reduce((sum, position) => sum + position.shares, 0);
    for (const position of positions) {
      position.valueUsd = tvl === null || totalShares === 0 ? null : tvl * position.shares / totalShares;
    }
  }

  private computePriceDeviation(poolId: string, currentPrice: number): number {
    const history = this.getPriceHistory(poolId, asSeconds(this.clock() - PRICE_DEVIATION_WINDOW_SECONDS));
    if (history.length < 2) return 0;
    const average = history.reduce((sum, point) => sum + point.price, 0) / history.length;
    return average === 0 ? 0 : Math.round(Math.abs(currentPrice - average) / average * 10_000);
  }

  /**
   * Evaluate every alert config for `poolId` against the latest stats.
   *
   * An alert notifies on the *crossing*: the first event on the breach side
   * of the threshold (per `comparison`) while its state is armed. Staying on
   * the breach side keeps the state disarmed (no repeat notification);
   * returning to the safe side — or a null, unmeasured value — re-arms it.
   * An optional per-config `cooldownSeconds` additionally allows a re-notify
   * while the metric remains on the breach side, once the window has elapsed
   * since the last fire.
   *
   * `emitAlerts` is false while `rebuild` replays retained events: state
   * still advances (so a dip-then-rise that happened before a restart is
   * replayed correctly) but nothing is returned or appended to
   * `firedAlerts`, which is already loaded from the store.
   */
  private checkAlerts(poolId: string, stats: PoolStats, emitAlerts: boolean): HealthAlert[] {
    const fired: HealthAlert[] = [];
    // On the live path "now" is the clock (the existing firedAt contract).
    // During a rebuild replay it is the event's own timestamp, so state
    // transitions stay on the event timeline instead of jumping to wall-clock.
    const now = emitAlerts ? this.clock() : stats.lastUpdate;
    for (const config of this.getAlertConfigs(poolId)) {
      const key = `${config.poolId}:${config.metric}`;
      const currentValue = config.metric === "price_deviation" ? stats.priceDeviationBps
        : config.metric === "tvl" ? stats.tvl : stats.volume24h;
      const threshold = config.metric === "price_deviation" ? config.thresholdBps! : config.thresholdValue!;
      const state = this.alertStates.get(key);
      // A null metric (e.g. TVL without token prices) never fires; treat it
      // as out of breach so the alert re-arms for the next real reading.
      if (currentValue === null) {
        if (state && !state.armed) this.alertStates.set(key, { armed: true, lastFiredAt: null });
        continue;
      }
      const inBreach = config.comparison === "below" ? currentValue < threshold : currentValue > threshold;
      if (!inBreach) {
        // Back on the safe side: re-arm for the next crossing.
        if (state && !state.armed) this.alertStates.set(key, { armed: true, lastFiredAt: null });
        continue;
      }
      const lastFiredAt = state?.lastFiredAt ?? null;
      const cooledDown = config.cooldownSeconds !== undefined && lastFiredAt !== null &&
        now - lastFiredAt >= config.cooldownSeconds;
      if (!(state?.armed ?? true) && !cooledDown) continue;
      const alert: HealthAlert = { poolId, metric: config.metric, threshold, currentValue, firedAt: now };
      this.alertStates.set(key, { armed: false, lastFiredAt: now });
      if (emitAlerts) {
        fired.push(alert);
        this.firedAlerts.push(alert);
      }
    }
    this.firedAlerts = this.firedAlerts.slice(-1000);
    return fired;
  }

  private pruneOldData(): void {
    const cutoff = this.clock() - RETENTION_SECONDS;
    this.events = this.events.filter((event) => event.timestamp >= cutoff);
    this.priceHistory = this.priceHistory.filter((point) => point.timestamp >= cutoff);
    this.firedAlerts = this.firedAlerts.filter((alert) => alert.firedAt >= cutoff);
  }

  private resetComputedState(): void {
    this.stats.clear();
    this.events = [];
    this.eventKeys.clear();
    this.positions.clear();
    this.priceHistory = [];
    this.rolling.clear();
    this.alertConfigs.clear();
    this.firedAlerts = [];
    this.alertStates.clear();
  }
}

export const defaultIndexer = new PoolIndexer();

export function seedDemoData(indexer: PoolIndexer): void {
  if (process.env.SEED_DEMO_DATA !== "true" || process.env.NODE_ENV === "production") return;
  const now = systemClock();
  indexer.indexEvent({
    id: "evt-1", poolId: "pool-demo", type: "swap", timestamp: asSeconds(now - 60),
    payload: { amountIn: 1000, amountOut: 120, fee: 3, token_in: "XLM", token_out: "USDC" },
  });
  indexer.indexEvent({
    id: "evt-2", poolId: "pool-demo", type: "add_liquidity", timestamp: asSeconds(now - 120),
    payload: { amountA: 500_000, amountB: 60_000, provider: "G...DEMO", shares: 5000, tokenA: "XLM", tokenB: "USDC" },
  });
}

export function storedAlertConfig(config: AlertConfig): StoredAlertConfig { return config; }
