import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { examConfigHash } from "../core/exam";
import type { Candle } from "../core/types";
import { AiGateway } from "../server/ai/gateway";
import { Bus } from "../server/bus";
import { Company } from "../server/company/company";
import { Intel } from "../server/intel";
import type { MarketData, MarketInfo } from "../server/market";
import { runNightShift } from "../server/night-shift";
import { PaperBroker } from "../server/paper";
import { formatPlainEnglishRules, SettingsStore } from "../server/settings";
import { Store } from "../server/store";
import { Telegram } from "../server/telegram";

function bars(n: number, intervalMs: number, drift: number): Candle[] {
  const end = Math.floor(Date.now() / intervalMs) * intervalMs - intervalMs;
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p = p * (1 + drift + (i % 3 === 0 ? -drift * 0.4 : 0));
    return { t: end - (n - 1 - i) * intervalMs, o, h: Math.max(o, p) * 1.002, l: Math.min(o, p) * 0.998, c: p, v: 1000 };
  });
}

function makeEnv() {
  const ltf = bars(400, 300_000, 0.002);
  const htf = bars(250, 3_600_000, 0.006);
  const px = ltf[ltf.length - 1].c;
  const info: MarketInfo = {
    index: 0, name: "BTC", szDecimals: 3, maxLeverage: 20, funding: 0.00001, markPx: px, midPx: px, oraclePx: px,
    premium: 0, oiUsd: 5e7, volumeUsd: 1e9, prevDayPx: px * 0.98, change24h: 2, spreadBps: 1,
  };
  const market: MarketData = {
    snapshot: async () => new Map([["BTC", info]]),
    mids: async () => ({ BTC: px }),
    midsUpdatedAt: () => Date.now(),
    candles: async (_c, iv) => (iv === "1h" ? htf : ltf),
    book: async () => ({ imbalance: 0.2, spreadBps: 1 }),
    crossFunding: async () => new Map(),
  };
  const store = new Store(":memory:");
  const bus = new Bus(store);
  const settings = new SettingsStore(store);
  settings.update({
    bot: { coins: ["BTC"], interval: "5m" },
    strategy: { entryThreshold: 0.1, adxChop: 0, minAtrPct: 0 },
    risk: { maxCostR: 5 },
    ai: { mode: "off", minConfidence: 0.5 },
    intel: { news: false, sentiment: false, macro: false, crossFunding: false },
  });
  const ai = new AiGateway(store, bus, { fetch: (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch });
  const intel = new Intel(bus, (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch);
  const broker = new PaperBroker(1000, "");
  const company = new Company({ broker, store, bus, settings, ai, intel, market });
  return { store, bus, settings, ai, broker, company, market, ltf };
}

describe("exam gate, human approval queue, night shift & coordinator digest", () => {
  it("refuses to arm when requireExamPass is enabled and exam is missing, failed, or stale", () => {
    const { company, settings } = makeEnv();
    settings.update({ bot: { requireExamPass: true } });

    expect(() => company.arm()).toThrow(/no walk-forward exam on record/);

    const hash = examConfigHash(settings.get().strategy, settings.get().risk);
    company.recordExam({
      coin: "BTC", interval: "5m", evaluatedAt: Date.now(), configHash: hash, passed: false,
      reasons: ["out-of-sample return -2.00% did not beat buy-and-hold +5.00%"],
      totalBotReturnPct: -2, totalBenchmarkReturnPct: 5, maxBotDrawdownPct: 4, maxBenchmarkDrawdownPct: 3,
      totalTrades: 8, totalFeesUsd: 0.5, totalFundingUsd: 0.1, periodsPassed: 1, periodsTotal: 4, periods: [], tableMarkdown: "",
    });
    expect(() => company.arm()).toThrow(/walk-forward exam failed/);

    company.recordExam({
      coin: "BTC", interval: "5m", evaluatedAt: Date.now(), configHash: hash, passed: true, reasons: [],
      totalBotReturnPct: 12, totalBenchmarkReturnPct: 5, maxBotDrawdownPct: 3, maxBenchmarkDrawdownPct: 8,
      totalTrades: 10, totalFeesUsd: 0.4, totalFundingUsd: 0.1, periodsPassed: 3, periodsTotal: 4, periods: [], tableMarkdown: "",
    });
    expect(() => company.arm()).not.toThrow();
    expect(company.state().bot.armed).toBe(true);

    // Changing strategy invalidates the previous exam
    settings.update({ strategy: { entryThreshold: 0.65 } });
    expect(company.examGateStatus().ok).toBe(false);
    expect(company.examGateStatus().reason).toMatch(/settings changed/);
  });

  it("queues audited trades when requireApproval is true and executes only after /approve", async () => {
    const { company, broker, settings, bus, store, ai } = makeEnv();
    settings.update({ bot: { requireApproval: true }, telegram: { token: "123:abc", chatIds: ["424242"] } });
    const sent: string[] = [];
    const tg = new Telegram({
      bus, settings, store, company, broker, ai, apiBase: "http://tg.test",
      fetch: (async (_u: string, init?: RequestInit) => {
        const b = JSON.parse(String(init?.body ?? "{}"));
        if (b.text) sent.push(b.text);
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
      }) as unknown as typeof fetch,
    });

    company.arm();
    await company.cycle();
    // Nothing executed automatically!
    expect((await broker.snapshot()).positions).toHaveLength(0);
    const pending = company.pendingApprovals();
    expect(pending).toHaveLength(1);

    // Approve via Telegram command
    await tg.handle("424242", `/approve ${pending[0].id}`);
    expect((await broker.snapshot()).positions).toHaveLength(1);

    // Coordinator digest & rules commands work
    await tg.handle("424242", "/digest");
    await tg.handle("424242", "/rules");
    await new Promise((r) => setTimeout(r, 60));
    expect(company.buildDailyDigest()).toMatch(/HL Quant Coordinator Digest/);
    expect(formatPlainEnglishRules(settings.get(), "paper")).toMatch(/-3\.0% daily loss/);
    expect(formatPlainEnglishRules(settings.get(), "paper")).toMatch(/-15\.0% drawdown/);
    tg.stop();
  });

  it("Night Shift reviews logged losses, writes reports/improvements.md, and NEVER mutates live settings", () => {
    const { store, settings, bus, company, ltf } = makeEnv();
    const before = structuredClone(settings.get());
    const now = Date.now();

    // Seed real logged losing trades (rapid stop-outs + reversal churn + fee drag)
    for (let i = 0; i < 3; i++) {
      store.upsertTrade({
        id: `t-${i}`, mode: "paper", source: "bot", coin: "BTC", side: "long", size: 0.1,
        entry: 100, exit: 99.6, pnl: -0.08, fees: 0.04, r: -1.0, leverage: 3,
        opened: now - (i + 1) * 3_600_000, closed: now - (i + 1) * 3_600_000 + 5 * 60_000,
        entryReason: "nervous long [defensive_breakout]", exitReason: i < 2 ? "stop" : "signal reversal",
      });
    }
    bus.log("warn", "risk", "guard", "Shield blocked entry: daily loss limit");
    bus.log("warn", "audit", "auditor", "Price drift detected");

    const dir = mkdtempSync(join(tmpdir(), "hlq-night-"));
    try {
      const report = runNightShift({
        store, settings, mode: "paper", rootDir: dir, reportPath: "reports/improvements.md",
        candlesByCoin: { BTC: ltf }, bus, company, now,
      });
      expect(report.summary.tradesReviewed).toBe(3);
      expect(report.proposals.length).toBeGreaterThan(0);
      expect(report.proposals[0].testResult.tested).toBe(true);

      const onDisk = readFileSync(join(dir, "reports/improvements.md"), "utf8");
      expect(onDisk).toContain("NO CHANGES WERE APPLIED AUTOMATICALLY");
      expect(onDisk).toContain("Ready-to-Apply Improvements");
      expect(onDisk).toContain("Walk-forward on BTC");

      // Critical invariant: live settings MUST be untouched
      expect(settings.get()).toEqual(before);
      expect(company.state().nightShift?.proposalsCount).toBe(report.proposals.length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
