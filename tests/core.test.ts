import { describe, expect, it } from "vitest";
import { atr, ema, rsi, sma } from "../core/indicators";
import { defaultRiskParams, riskGate, shieldCheck, sizePosition, trailStop } from "../core/risk";
import { classifyRegime, defaultStrategyParams, evaluate, PLAYBOOKS, resample } from "../core/strategy";
import { backtest } from "../core/backtest";
import { runWalkForwardExam } from "../core/exam";
import type { Candle } from "../core/types";

// deterministic synthetic market so tests never depend on the network
function series(n: number, drift: number, noise = 0.002, seed = 1): Candle[] {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p = p * (1 + drift + rnd() * noise);
    const c = p;
    return { t: i * 300_000, o, h: Math.max(o, c) * (1 + Math.abs(rnd()) * noise), l: Math.min(o, c) * (1 - Math.abs(rnd()) * noise), c, v: 100 + rnd() * 20 };
  });
}

describe("indicators", () => {
  it("sma and ema converge on a constant series", () => {
    const v = Array(50).fill(5);
    expect(sma(v, 10).at(-1)).toBeCloseTo(5);
    expect(ema(v, 10).at(-1)).toBeCloseTo(5);
    expect(Number.isNaN(ema(v, 10)[8])).toBe(true);
  });
  it("rsi is 100 for strictly rising prices and ~0 for falling", () => {
    const up = Array.from({ length: 40 }, (_, i) => i + 1);
    expect(rsi(up, 14).at(-1)).toBe(100);
    expect(rsi([...up].reverse(), 14).at(-1)).toBeLessThan(1);
  });
  it("atr equals the constant bar range", () => {
    const h = Array(30).fill(11);
    const l = Array(30).fill(9);
    const c = Array(30).fill(10);
    expect(atr(h, l, c, 14).at(-1)).toBeCloseTo(2);
  });
});

describe("risk sizing & Shield", () => {
  const r = { ...defaultRiskParams };
  it("uses tightened 3% daily stop and 15% drawdown kill switch defaults", () => {
    expect(r.dailyLossLimitPct).toBe(0.03);
    expect(r.maxDrawdownPct).toBe(0.15);
  });
  it("caps loss at the stop to the risk budget plus fees", () => {
    const s = sizePosition(1000, 100, 1, "long", 20, r);
    expect(s.ok).toBe(true);
    expect(s.stopPx).toBeCloseTo(100 - r.stopAtr);
    expect(s.riskUsd).toBeLessThanOrEqual(1000 * r.riskPerTradePct + 1e-9);
  });
  it("never exceeds max leverage", () => {
    const s = sizePosition(10, 100, 0.5, "short", 50, { ...r, maxCostR: 1 });
    expect(s.notional).toBeLessThanOrEqual(10 * r.maxLeverage);
  });
  it("bumps a $10 account to the $10 exchange minimum only when risk stays acceptable", () => {
    const ok = sizePosition(10, 100, 1, "long", 20, { ...r, riskPerTradePct: 0.02 });
    expect(ok.ok).toBe(true);
    expect(ok.notional).toBeGreaterThanOrEqual(10);
    const tooWide = sizePosition(10, 100, 10, "long", 20, { ...r, riskPerTradePct: 0.02 });
    expect(tooWide.ok).toBe(false);
  });
  it("rejects trades whose fees eat too much of the stop", () => {
    const s = sizePosition(1000, 100, 0.05, "long", 20, r);
    expect(s.ok).toBe(false);
    expect(s.reason).toMatch(/fees/);
  });
  it("trailing stop only ever tightens", () => {
    const st = trailStop("long", 100, 98, 98, 99, 1, r);
    expect(st).toBe(98);
    const be = trailStop("long", 100, 98, 98, 102.1, 1, r);
    expect(be).toBeGreaterThanOrEqual(100);
    const back = trailStop("long", 100, 98, be, 101, 1, r);
    expect(back).toBe(be);
    const sh = trailStop("short", 100, 102, 102, 97, 1, r);
    expect(sh).toBeLessThanOrEqual(100);
  });
  it("kill switch (-15%) and daily limit (-3%) block new trades", () => {
    expect(riskGate({ equity: 8.49, peakEquity: 10, dayStartEquity: 8.49, openPositions: 0 }, r).reason).toMatch(/KILL/);
    expect(riskGate({ equity: 9.69, peakEquity: 9.8, dayStartEquity: 10, openPositions: 0 }, r).ok).toBe(false);
    expect(riskGate({ equity: 10, peakEquity: 10, dayStartEquity: 10, openPositions: 1 }, r).ok).toBe(false);
    expect(riskGate({ equity: 10, peakEquity: 10, dayStartEquity: 10, openPositions: 0 }, r).ok).toBe(true);
  });
  it("shieldCheck blocks missing stops, duplicates, stale feeds, and triggers killSwitch at 15% DD", () => {
    const ok = shieldCheck(
      { coin: "BTC", side: "long", size: 0.1, price: 100, stopPx: 98, takePx: 104, leverage: 2, priceAgeMs: 1000, maxPriceAgeMs: 60_000 },
      { equity: 100, peakEquity: 100, dayStartEquity: 100, openPositions: 0 },
      r,
    );
    expect(ok.ok).toBe(true);

    const bad = shieldCheck(
      { coin: "BTC", side: "long", size: 0.1, price: 100, stopPx: null, leverage: 2, duplicate: true, priceAgeMs: 120_000, maxPriceAgeMs: 60_000 },
      { equity: 84, peakEquity: 100, dayStartEquity: 85, openPositions: 0 },
      r,
    );
    expect(bad.ok).toBe(false);
    expect(bad.killSwitch).toBe(true);
    expect(bad.reasons.join(" | ")).toMatch(/KILL SWITCH/);
    expect(bad.reasons.join(" | ")).toMatch(/duplicate/);
    expect(bad.reasons.join(" | ")).toMatch(/stale/);
    expect(bad.reasons.join(" | ")).toMatch(/missing stop/);
  });
});

describe("4-regime strategy & playbooks", () => {
  it("stays flat without enough history", () => {
    const k = series(50, 0);
    expect(evaluate("X", k, resample(k, 3_600_000)).action).toBe("flat");
  });
  it("classifies all 4 regimes distinctly and selects matching playbooks", () => {
    expect(classifyRegime({ adx: 30, atrPct: 0.005, volRatio: 1.0, dropFromRecentHighPct: 0.005, price: 105, emaSlow: 102, emaTrend: 98, rsi: 58, htfBias: 0.5 })).toBe("calm");
    expect(classifyRegime({ adx: 16, atrPct: 0.004, volRatio: 1.0, dropFromRecentHighPct: 0.005, price: 100, emaSlow: 100, emaTrend: 100, rsi: 50, htfBias: 0.0 })).toBe("ranging");
    expect(classifyRegime({ adx: 24, atrPct: 0.018, volRatio: 1.7, dropFromRecentHighPct: 0.015, price: 99, emaSlow: 100, emaTrend: 98, rsi: 46, htfBias: 0.1 })).toBe("nervous");
    expect(classifyRegime({ adx: 35, atrPct: 0.025, volRatio: 2.5, dropFromRecentHighPct: 0.06, price: 90, emaSlow: 98, emaTrend: 100, rsi: 25, htfBias: -0.6 })).toBe("free_fall");
    expect(PLAYBOOKS.calm.id).toBe("trend_follow");
    expect(PLAYBOOKS.ranging.id).toBe("mean_reversion");
    expect(PLAYBOOKS.nervous.id).toBe("defensive_breakout");
    expect(PLAYBOOKS.free_fall.id).toBe("capital_preservation");
    expect(PLAYBOOKS.free_fall.allowLong).toBe(false);
  });
  it("produces bounded scores, regime metadata, and named factors", () => {
    const k = series(1000, 0.0008);
    const sig = evaluate("X", k, resample(k, 3_600_000));
    expect(Math.abs(sig.score)).toBeLessThanOrEqual(1);
    expect(sig.atr).toBeGreaterThan(0);
    expect(["calm", "ranging", "nervous", "free_fall"]).toContain(sig.regime);
    expect(sig.playbook).toBe(PLAYBOOKS[sig.regime].id);
    if (sig.action !== "flat") expect(sig.factors.length).toBeGreaterThan(0);
  });
  it("blocks longs during free_fall crash cascades", () => {
    const base = series(900, 0.0003, 0.002, 3);
    let p = base[base.length - 1].c;
    const t0 = base[base.length - 1].t;
    for (let i = 1; i <= 10; i++) {
      const o = p;
      p = p * 0.985; // rapid ~14% waterfall crash
      base.push({ t: t0 + i * 300_000, o, h: o * 1.001, l: p * 0.998, c: p, v: 500 });
    }
    const sig = evaluate("CRASH", base, resample(base, 3_600_000), {}, defaultStrategyParams);
    expect(sig.regime).toBe("free_fall");
    expect(sig.playbook).toBe("capital_preservation");
    expect(sig.action).toBe("flat");
  });
  it("resample aggregates ohlcv correctly", () => {
    const k = series(24, 0.001);
    const h = resample(k, 3_600_000);
    expect(h).toHaveLength(2);
    expect(h[0].o).toBe(k[0].o);
    expect(h[0].c).toBe(k[11].c);
    expect(h[0].h).toBe(Math.max(...k.slice(0, 12).map((x) => x.h)));
  });
});

describe("backtest & walk-forward exam", () => {
  it("accounts every trade (including fees and funding) into final equity and respects the kill switch", () => {
    const k = series(3000, 0.0002, 0.006, 7);
    const r = backtest("X", k, { equity: 100, fundingRatePerHour: 0.00005 });
    const sum = r.trades.reduce((a, t) => a + t.pnl, 0);
    expect(r.endEquity).toBeCloseTo(100 + sum, 6);
    expect(r.maxDrawdownPct).toBeLessThanOrEqual(defaultRiskParams.maxDrawdownPct * 100 + 5);
    if (r.trades.length > 0) expect(r.totalFunding).toBeGreaterThanOrEqual(0);
    expect(r.regimesSeen.length).toBeGreaterThan(0);
  });

  it("walk-forward exam evaluates unseen periods without lookahead and produces a period table", () => {
    const k = series(1400, 0.0005, 0.005, 11);
    const ex1 = runWalkForwardExam("X", k, { interval: "5m", folds: 3, equity: 100 });
    expect(ex1.periodsTotal).toBe(3);
    expect(ex1.tableMarkdown).toContain("| Period |");
    expect(ex1.tableMarkdown).toContain("| 1 |");

    // Zero-lookahead proof: drastically mutate ONLY the final fold's candles and confirm Period 1 is bit-for-bit identical
    const mutated = k.map((bar, idx) => (idx >= 1200 ? { ...bar, o: bar.o * 0.2, h: bar.h * 0.2, l: bar.l * 0.2, c: bar.c * 0.2 } : bar));
    const ex2 = runWalkForwardExam("X", mutated, { interval: "5m", folds: 3, equity: 100 });
    expect(ex2.periods[0].botReturnPct).toBe(ex1.periods[0].botReturnPct);
    expect(ex2.periods[0].tunedParams).toEqual(ex1.periods[0].tunedParams);
  });

  it("walk-forward exam refuses to pass when bot fails to beat buy-and-hold", () => {
    // Strong relentless bull run where a flat/conservative strategy cannot beat Buy & Hold
    const bull = series(1200, 0.0015, 0.001, 5);
    const flatEval = (coin: string, ltf: Candle[]) => ({
      coin, time: ltf[ltf.length - 1].t, price: ltf[ltf.length - 1].c, score: 0, action: "flat" as const,
      regime: "calm" as const, playbook: "trend_follow" as const, riskMultiplier: 1, stopAtrMult: 1, takeAtrMult: 1,
      volRatio: 1, atr: 1, factors: [], reason: "always flat",
    });
    const ex = runWalkForwardExam("BULL", bull, { interval: "5m", folds: 3, equity: 100, evaluator: flatEval });
    expect(ex.passed).toBe(false);
    expect(ex.reasons.join(" ")).toMatch(/did not beat buy-and-hold/);
  });
});
