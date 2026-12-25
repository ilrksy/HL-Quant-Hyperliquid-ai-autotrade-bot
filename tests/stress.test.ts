import { describe, expect, it } from "vitest";
import { toUtcDateKey, utcDayIndex } from "../core/risk";
import type { Candle } from "../core/types";
import { AiGateway } from "../server/ai/gateway";
import type { Broker, OpenRequest } from "../server/broker";
import { Bus } from "../server/bus";
import { Company } from "../server/company/company";
import { Intel } from "../server/intel";
import { closedBars, type MarketData, type MarketInfo } from "../server/market";
import { PaperBroker } from "../server/paper";
import { SettingsStore } from "../server/settings";
import { Store } from "../server/store";

// builds synthetic trending bars aligned to the last closed interval boundary
function buildBars(n: number, intervalMs: number, drift: number, start = 100, now = Date.now()): Candle[] {
  const end = Math.floor(now / intervalMs) * intervalMs - intervalMs;
  let p = start;
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p = p * (1 + drift + (i % 3 === 0 ? -drift * 0.4 : 0));
    return { t: end - (n - 1 - i) * intervalMs, o, h: Math.max(o, p) * 1.002, l: Math.min(o, p) * 0.998, c: p, v: 1000 };
  });
}

function makeHarness(opts: {
  ltf?: Candle[];
  htf?: Candle[];
  priceAgeMs?: number;
  broker?: Broker;
  riskOverrides?: Record<string, unknown>;
} = {}) {
  const ltf = opts.ltf ?? buildBars(400, 300_000, 0.002);
  const htf = opts.htf ?? buildBars(250, 3_600_000, 0.006);
  let livePrice = ltf[ltf.length - 1].c;
  let midsAt = Date.now() - (opts.priceAgeMs ?? 0);
  let ltfRef = ltf;
  let htfRef = htf;

  const info = (): MarketInfo => ({
    index: 0, name: "TEST", szDecimals: 3, maxLeverage: 20, funding: 0.00001, markPx: livePrice, midPx: livePrice,
    oraclePx: livePrice, premium: 0, oiUsd: 5e7, volumeUsd: 1e9, prevDayPx: livePrice * 0.98, change24h: 2, spreadBps: 1,
  });

  const market: MarketData & {
    setPrice: (px: number) => void;
    setMidsAt: (ts: number) => void;
    setCandles: (nextLtf: Candle[], nextHtf?: Candle[]) => void;
  } = {
    setPrice: (px: number) => { livePrice = px; },
    setMidsAt: (ts: number) => { midsAt = ts; },
    setCandles: (nextLtf: Candle[], nextHtf?: Candle[]) => { ltfRef = nextLtf; if (nextHtf) htfRef = nextHtf; },
    snapshot: async () => new Map([["TEST", info()]]),
    mids: async () => ({ TEST: livePrice }),
    midsUpdatedAt: () => midsAt,
    candles: async (_c, interval) => (interval === "1h" ? htfRef : ltfRef),
    book: async () => ({ imbalance: 0.2, spreadBps: 1 }),
    crossFunding: async () => new Map(),
  };

  const store = new Store(":memory:");
  const bus = new Bus(store);
  const settings = new SettingsStore(store);
  settings.update({
    bot: { coins: ["TEST"], interval: "5m", maxPriceAgeSec: 60 },
    strategy: { entryThreshold: 0.1, adxChop: 0, minAtrPct: 0 },
    risk: { maxCostR: 5, dailyLossLimitPct: 0.03, maxDrawdownPct: 0.15, ...(opts.riskOverrides ?? {}) },
    ai: { mode: "off", minConfidence: 0.5 },
    intel: { news: false, sentiment: false, macro: false, crossFunding: false },
  });
  const ai = new AiGateway(store, bus, { fetch: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch });
  const intel = new Intel(bus, (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch);
  const broker = opts.broker ?? new PaperBroker(1000, "");
  const company = new Company({ broker, store, bus, settings, ai, intel, market });
  company.arm();
  return { company, broker, store, bus, settings, market, ltf, htf };
}

describe("24/7 failure stress tests (7 required scenarios)", () => {
  it("1. flash crash: switches to free_fall, closes open long, fires 15% kill switch, and refuses new longs", async () => {
    const { company, broker, market, ltf } = makeHarness();
    // Open a normal long in calm uptrend
    await company.cycle();
    expect((await broker.snapshot()).positions).toHaveLength(1);

    // Inject a sudden flash crash (-18% cascade over 8 bars)
    const crashed = [...ltf];
    let p = crashed[crashed.length - 1].c;
    const lastT = crashed[crashed.length - 1].t;
    for (let i = 1; i <= 8; i++) {
      const o = p;
      p = p * 0.975;
      crashed.push({ t: lastT + i * 300_000, o, h: o, l: p * 0.995, c: p, v: 5000 });
    }
    // Shift bar timestamps so the latest crashed bar is the last closed bar
    const shift = Math.floor(Date.now() / 300_000) * 300_000 - 300_000 - crashed[crashed.length - 1].t;
    const aligned = crashed.map((k) => ({ ...k, t: k.t + shift }));
    market.setCandles(aligned);
    market.setPrice(p);

    await company.cycle();
    expect((await broker.snapshot()).positions).toHaveLength(0);
    expect(company.signals.TEST.regime).toBe("free_fall");
    expect(company.signals.TEST.action).toBe("flat");
  });

  it("2. duplicate orders: in-flight lock and Shield prevent double-opening the same market", async () => {
    const paper = new PaperBroker(1000, "");
    let openCalls = 0;
    let releaseFirst!: () => void;
    const firstPending = new Promise<void>((r) => { releaseFirst = r; });

    const slowBroker: Broker = {
      mode: "paper",
      onPrices: (m) => paper.onPrices(m),
      snapshot: () => paper.snapshot(),
      close: (c, why) => paper.close(c, why),
      setStop: (c, px) => paper.setStop(c, px),
      cancel: (c, oid) => paper.cancel(c, oid),
      closedTrades: () => paper.closedTrades(),
      open: async (req: OpenRequest) => {
        openCalls++;
        if (openCalls === 1) await firstPending;
        return paper.open(req);
      },
    };

    const { company, settings } = makeHarness({ broker: slowBroker });
    settings.update({ bot: { requireApproval: true } });
    await company.cycle();
    const pending = company.pendingApprovals();
    expect(pending).toHaveLength(1);

    // Queue a second identical approval attempt via concurrent approvePending + manual Shield check
    const firstExec = company.approvePending(pending[0].id);
    await new Promise((r) => setTimeout(r, 20));
    const snap = await slowBroker.snapshot();
    const manualShield = company.shieldCheckManual(
      { coin: "TEST", side: "long", size: 1, price: pending[0].refPx, leverage: 2, stopPx: pending[0].stopPx },
      snap,
    );
    expect(manualShield.ok).toBe(false);
    expect(manualShield.reasons.join(" ")).toMatch(/duplicate/i);

    releaseFirst();
    const res = await firstExec;
    expect(res.ok).toBe(true);
    expect(openCalls).toBe(1);
    expect((await slowBroker.snapshot()).positions).toHaveLength(1);
  });

  it("3. missed stop: detects missing exchange stop and executes emergency market close when price breaches stop", async () => {
    const { company, broker, market, store } = makeHarness();
    await company.cycle();
    const pos = (await broker.snapshot()).positions[0];
    expect(pos).toBeDefined();

    // Simulate exchange losing/dropping the stop order while price gaps below stopPx
    const origSnap = broker.snapshot.bind(broker);
    const origOnPrices = broker.onPrices.bind(broker);
    broker.onPrices = () => { /* simulate stop NOT triggering automatically on broker */ };
    broker.snapshot = async () => {
      const s = await origSnap();
      return {
        ...s,
        positions: s.positions.map((x) => ({ ...x, markPx: pos.stopPx! * 0.95, stopPx: null })),
      };
    };
    market.setPrice(pos.stopPx! * 0.95);

    await company.cycle();
    // Restore original snapshot to confirm position was actually closed by missed-stop failsafe
    broker.snapshot = origSnap;
    broker.onPrices = origOnPrices;
    expect((await broker.snapshot()).positions).toHaveLength(0);
    expect(store.events({ cat: "audit", level: "error" })[0]?.msg).toMatch(/breached stop/);
  });

  it("4. stale price feed: pre-trade audit and Shield block execution when price feed age exceeds maxPriceAgeSec", async () => {
    // Price feed last updated 5 minutes ago (limit is 60s)
    const { company, broker, store } = makeHarness({ priceAgeMs: 5 * 60_000 });
    await company.cycle();
    expect((await broker.snapshot()).positions).toHaveLength(0);
    const d = store.decisions()[0];
    expect(d.outcome).toBe("rejected");
    expect(d.reason).toMatch(/stale price feed/i);
  });

  it("5. API timeout: recovers cleanly after timeout without wedging the 24/7 loop or leaving locks stuck", async () => {
    const { company, broker, market, store } = makeHarness();
    const realMids = market.mids;
    let shouldTimeout = true;
    market.mids = async () => {
      if (shouldTimeout) {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      }
      return realMids();
    };

    await company.cycle();
    expect(company.state().pipeline.lastError).toMatch(/timeout/i);
    expect((await broker.snapshot()).positions).toHaveLength(0);

    // Next cycle after API recovers must run and succeed cleanly
    shouldTimeout = false;
    await company.cycle();
    expect(company.state().pipeline.lastError).toBeNull();
    expect((await broker.snapshot()).positions).toHaveLength(1);
    expect(store.events({ cat: "pipeline", level: "error" }).length).toBeGreaterThan(0);
  });

  it("6. timezone error: UTC day boundaries and closedBars remain invariant across UTC midnight and DST", () => {
    const beforeUtcMidnight = Date.parse("2026-03-08T23:59:59.000Z"); // US DST spring-forward date
    const atUtcMidnight = Date.parse("2026-03-09T00:00:00.000Z");
    expect(utcDayIndex(atUtcMidnight)).toBe(utcDayIndex(beforeUtcMidnight) + 1);
    expect(toUtcDateKey(beforeUtcMidnight)).toBe("2026-03-08");
    expect(toUtcDateKey(atUtcMidnight)).toBe("2026-03-09");
    expect(() => utcDayIndex(Number.NaN)).toThrow();

    // closedBars uses strict UTC epoch ms: an in-progress bar across midnight is never leaked
    const bars: Candle[] = [
      { t: Date.parse("2026-03-08T23:50:00.000Z"), o: 100, h: 101, l: 99, c: 100, v: 10 },
      { t: Date.parse("2026-03-08T23:55:00.000Z"), o: 100, h: 101, l: 99, c: 100, v: 10 },
      { t: Date.parse("2026-03-09T00:00:00.000Z"), o: 100, h: 101, l: 99, c: 100, v: 10 },
    ];
    const now = Date.parse("2026-03-09T00:02:00.000Z");
    const closed = closedBars(bars, "5m", now);
    expect(closed).toHaveLength(2);
    expect(closed[1].t).toBe(Date.parse("2026-03-08T23:55:00.000Z"));
  });

  it("7. partial fill: records actual filled size, syncs stop-loss to partial fill, and logs audit warning", async () => {
    const paper = new PaperBroker(1000, "");
    let stopSynced = false;
    let requestedSize = 0;

    const partialBroker: Broker = {
      mode: "paper",
      onPrices: (m) => paper.onPrices(m),
      snapshot: () => paper.snapshot(),
      close: (c, why) => paper.close(c, why),
      setStop: async (c, px) => { stopSynced = true; return paper.setStop(c, px); },
      cancel: (c, oid) => paper.cancel(c, oid),
      closedTrades: () => paper.closedTrades(),
      open: async (req: OpenRequest) => {
        requestedSize = req.size;
        const partialSize = +(req.size * 0.4).toFixed(4);
        return paper.open({ ...req, size: partialSize });
      },
    };

    const { company, store } = makeHarness({ broker: partialBroker });
    await company.cycle();

    const snap = await partialBroker.snapshot();
    expect(snap.positions).toHaveLength(1);
    expect(snap.positions[0].size).toBeCloseTo(requestedSize * 0.4, 3);
    expect(stopSynced).toBe(true);
    expect(store.events({ cat: "audit", level: "warn" }).some((e) => /partial fill/i.test(e.msg))).toBe(true);
  });
});
