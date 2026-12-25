import type { Candle, MarketExtras, PlaybookId, Regime, Signal, SignalFactor } from "./types";
import { adx, atr, clamp, ema, last, rsi, sma, stdev, vwap } from "./indicators";

// tunable model thresholds exposed in the dashboard
export interface StrategyParams {
  entryThreshold: number; // |score| needed to open in calm/ranging
  adxTrend: number; // ADX above this with orderly volatility = calm trend
  adxChop: number; // ADX below this in ranging = dead chop (stand aside)
  minAtrPct: number; // skip dead markets (fees dominate)
  nervousVolRatio: number; // ATR / baseline ATR above this = nervous regime
  nervousAtrPct: number; // absolute ATR% above this = nervous regime
  freeFallDropPct: number; // drop from recent 12-bar high above this = free fall crash
  freeFallVolRatio: number; // ATR spike combined with breakdown = free fall crash
  allowCrashShorts: boolean; // if false (default), free_fall stands aside completely to preserve capital
}

// conservative defaults that favour standing aside over marginal setups and protect capital during crashes
export const defaultStrategyParams: StrategyParams = {
  entryThreshold: 0.5,
  adxTrend: 22,
  adxChop: 14,
  minAtrPct: 0.0012,
  nervousVolRatio: 1.5,
  nervousAtrPct: 0.015,
  freeFallDropPct: 0.035,
  freeFallVolRatio: 2.2,
  allowCrashShorts: false,
};

// playbook behavior bound to each of the 4 market regimes
export interface PlaybookSpec {
  id: PlaybookId;
  regime: Regime;
  label: string;
  description: string;
  riskMultiplier: number;
  stopAtrMult: number;
  takeAtrMult: number;
  thresholdBump: number;
  allowLong: boolean;
  allowShort: boolean;
}

// explicit per-regime playbooks so the strategy never trades a crash the same way as a calm trend
export const PLAYBOOKS: Record<Regime, PlaybookSpec> = {
  calm: {
    id: "trend_follow",
    regime: "calm",
    label: "Trend Following",
    description: "Orderly directional flow: follow HTF bias and EMA/momentum alignment at full budgeted risk.",
    riskMultiplier: 1.0,
    stopAtrMult: 1.0,
    takeAtrMult: 1.0,
    thresholdBump: 0,
    allowLong: true,
    allowShort: true,
  },
  ranging: {
    id: "mean_reversion",
    regime: "ranging",
    label: "Mean Reversion",
    description: "Bounded low-ADX market: fade stretched z-score/RSI/VWAP extremes with tighter targets and 0.75x risk.",
    riskMultiplier: 0.75,
    stopAtrMult: 0.9,
    takeAtrMult: 0.85,
    thresholdBump: 0.03,
    allowLong: true,
    allowShort: true,
  },
  nervous: {
    id: "defensive_breakout",
    regime: "nervous",
    label: "Defensive Breakout",
    description: "Elevated volatility: require stronger HTF-aligned confirmation, widen stops against wicks, halve risk.",
    riskMultiplier: 0.5,
    stopAtrMult: 1.25,
    takeAtrMult: 1.0,
    thresholdBump: 0.15,
    allowLong: true,
    allowShort: true,
  },
  free_fall: {
    id: "capital_preservation",
    regime: "free_fall",
    label: "Capital Preservation",
    description: "Crash cascade detected: block all longs, protect open longs, and stand aside unless crash shorts are explicitly opted in.",
    riskMultiplier: 0.35,
    stopAtrMult: 1.4,
    takeAtrMult: 1.2,
    thresholdBump: 0.2,
    allowLong: false,
    allowShort: true,
  },
};

// human-friendly display name for a regime
export const REGIME_LABEL: Record<Regime, string> = {
  calm: "calm",
  ranging: "ranging",
  nervous: "nervous",
  free_fall: "free fall",
};

// enough history for the slowest indicator to be warmed up
export const MIN_BARS = 220;

// builds higher-timeframe bars from lower ones so backtests can see the same htf bias as live
export function resample(candles: Candle[], bucketMs: number): Candle[] {
  const out: Candle[] = [];
  for (const k of candles) {
    const t = Math.floor(k.t / bucketMs) * bucketMs;
    const cur = out[out.length - 1];
    if (cur && cur.t === t) {
      cur.h = Math.max(cur.h, k.h);
      cur.l = Math.min(cur.l, k.l);
      cur.c = k.c;
      cur.v += k.v;
    } else out.push({ ...k, t });
  }
  return out;
}

// inputs needed to classify the current market regime deterministically
export interface RegimeInputs {
  adx: number;
  atrPct: number;
  volRatio: number;
  dropFromRecentHighPct: number;
  price: number;
  emaSlow: number;
  emaTrend: number;
  rsi: number;
  htfBias: number;
}

// classifies a bar into calm, ranging, nervous, or free_fall — crash protection always wins priority
export function classifyRegime(x: RegimeInputs, p: StrategyParams = defaultStrategyParams): Regime {
  const rapidCrash = x.dropFromRecentHighPct >= p.freeFallDropPct && x.price < x.emaSlow && x.rsi <= 42;
  const volCascade = x.volRatio >= p.freeFallVolRatio && x.price < x.emaTrend && x.rsi <= 35 && x.htfBias < -0.2;
  if (rapidCrash || volCascade) return "free_fall";
  if (x.volRatio >= p.nervousVolRatio || x.atrPct >= p.nervousAtrPct) return "nervous";
  if (x.adx >= p.adxTrend && x.atrPct >= p.minAtrPct) return "calm";
  return "ranging";
}

// 4-regime multi-factor model: switches playbooks across calm, ranging, nervous and free_fall markets
export function evaluate(
  coin: string,
  ltf: Candle[],
  htf: Candle[],
  extras: MarketExtras = {},
  p: StrategyParams = defaultStrategyParams,
): Signal {
  const c = ltf.map((k) => k.c);
  const h = ltf.map((k) => k.h);
  const l = ltf.map((k) => k.l);
  const v = ltf.map((k) => k.v);
  const price = last(c);
  const time = ltf[ltf.length - 1]?.t ?? 0;
  const flat = (reason: string, regime: Regime = "ranging", a = 0, volRatio = 1): Signal => {
    const pb = PLAYBOOKS[regime];
    return {
      coin, time, price, score: 0, action: "flat", regime, playbook: pb.id,
      riskMultiplier: pb.riskMultiplier, stopAtrMult: pb.stopAtrMult, takeAtrMult: pb.takeAtrMult,
      volRatio, atr: a, factors: [], reason,
    };
  };
  if (ltf.length < MIN_BARS || htf.length < 60) return flat("insufficient history");

  const atrS = atr(h, l, c, 14);
  const a = last(atrS);
  const atrPct = price > 0 ? a / price : 0;
  const baselineSlice = atrS.slice(-49, -1).filter((x) => Number.isFinite(x) && x > 0);
  const atrBase = baselineSlice.length ? baselineSlice.reduce((acc, x) => acc + x, 0) / baselineSlice.length : a;
  const volRatio = atrBase > 0 ? a / atrBase : 1;

  const recentHigh = Math.max(...h.slice(-12));
  const dropFromRecentHighPct = recentHigh > 0 ? (recentHigh - price) / recentHigh : 0;

  const adxV = last(adx(h, l, c, 14));
  const fast = ema(c, 9);
  const slow = ema(c, 21);
  const trendE = ema(c, 100);
  const rsiV = last(rsi(c, 14));
  const mean = sma(c, 20);
  const sd = stdev(c, 20);
  const z = (price - last(mean)) / (last(sd) || 1);
  const vw = last(vwap(h, l, c, v, 48));
  const volMean = last(sma(v, 48));
  const volZ = volMean > 0 ? last(v) / volMean - 1 : 0;

  const hc = htf.map((k) => k.c);
  const hFast = ema(hc, 20);
  const hSlow = ema(hc, 50);
  const hSlope = (last(hFast) - hFast[hFast.length - 4]) / (last(hFast) || 1);
  const htfBias = clamp(((last(hFast) - last(hSlow)) / last(hSlow)) * 100 + hSlope * 200);

  const regime = classifyRegime(
    { adx: adxV, atrPct, volRatio, dropFromRecentHighPct, price, emaSlow: last(slow), emaTrend: last(trendE), rsi: rsiV, htfBias },
    p,
  );
  const pb = PLAYBOOKS[regime];

  if (atrPct < p.minAtrPct && regime !== "free_fall") {
    return flat(`dead volatility (${(atrPct * 100).toFixed(2)}%): standing aside`, "ranging", a, volRatio);
  }

  const factors: SignalFactor[] = [];
  const add = (name: string, value: number, weight: number) =>
    factors.push({ name, value: clamp(Number.isFinite(value) ? value : 0), weight });

  if (regime === "calm") {
    // Trend-following playbook
    add("htf_bias", htfBias, 0.3);
    add("ema_cross", ((last(fast) - last(slow)) / (a || 1)) * 0.8, 0.25);
    add("trend_ema", ((price - last(trendE)) / (a || 1)) * 0.3, 0.15);
    // Momentum without chasing exhaustion: peaks around RSI 60/40, fades past 75/25.
    const r = (rsiV - 50) / 25;
    add("rsi_momo", Math.abs(rsiV - 50) > 25 ? r * 0.3 : r, 0.15);
    add("volume", Math.sign(price - c[c.length - 2]) * clamp(volZ, 0, 1), 0.05);
  } else if (regime === "ranging") {
    // Mean-reversion playbook
    add("zscore_revert", -z / 2.2, 0.35);
    add("rsi_revert", -(rsiV - 50) / 20, 0.25);
    add("vwap_revert", -((price - vw) / (a || 1)) * 0.5, 0.15);
    add("htf_bias", htfBias, 0.15);
  } else if (regime === "nervous") {
    // Defensive breakout playbook: require strong HTF + trend + volume agreement
    add("htf_bias", htfBias, 0.35);
    add("ema_cross", ((last(fast) - last(slow)) / (a || 1)) * 0.7, 0.25);
    add("trend_ema", ((price - last(trendE)) / (a || 1)) * 0.35, 0.2);
    add("volume", Math.sign(price - c[c.length - 2]) * clamp(volZ, 0, 1), 0.15);
  } else {
    // Free fall / capital preservation playbook: bearish momentum tracking only
    add("crash_velocity", -clamp(dropFromRecentHighPct / Math.max(0.01, p.freeFallDropPct), 0, 1), 0.4);
    add("htf_bias", htfBias, 0.3);
    add("ema_cross", ((last(fast) - last(slow)) / (a || 1)) * 0.6, 0.2);
    add("volume", Math.sign(price - c[c.length - 2]) * clamp(volZ, 0, 1), 0.1);
  }
  if (extras.bookImbalance !== undefined) add("book_imbalance", extras.bookImbalance * 1.5, 0.05);
  // Crowded funding is a mild contrarian signal (longs paying = crowded long).
  if (extras.funding !== undefined) add("funding", -extras.funding / 0.0001, 0.05);

  const wsum = factors.reduce((s, f) => s + f.weight, 0);
  const score = clamp(factors.reduce((s, f) => s + f.value * f.weight, 0) / (wsum || 1));
  const effThreshold = Math.min(0.95, p.entryThreshold + pb.thresholdBump);

  let action: Signal["action"] = "flat";
  let reason = `${REGIME_LABEL[regime]} [${pb.id}]: score ${score.toFixed(2)} below ${effThreshold.toFixed(2)}`;

  if (regime === "free_fall") {
    if (!p.allowCrashShorts) {
      reason = `free fall (-${(dropFromRecentHighPct * 100).toFixed(1)}%, vol ${volRatio.toFixed(1)}x): capital preservation — standing aside`;
    } else if (score <= -effThreshold && htfBias < -0.3) {
      action = "short";
      reason = `free fall short [${pb.id}] | drop ${(dropFromRecentHighPct * 100).toFixed(1)}% | score ${score.toFixed(2)} | vol ${volRatio.toFixed(1)}x`;
    } else {
      reason = `free fall (-${(dropFromRecentHighPct * 100).toFixed(1)}%): longs blocked, short setup unconfirmed`;
    }
  } else if (regime === "ranging" && adxV < p.adxChop) {
    reason = `ranging chop (ADX ${adxV.toFixed(1)} < ${p.adxChop}): standing aside`;
  } else if (Math.abs(score) >= effThreshold) {
    const dir = score > 0 ? "long" : "short";
    // Never fight a strong higher-timeframe trend; in nervous markets require strict alignment.
    const htfVeto = regime === "nervous"
      ? (dir === "long" && htfBias < 0.15) || (dir === "short" && htfBias > -0.15)
      : (dir === "long" && htfBias < -0.4) || (dir === "short" && htfBias > 0.4);
    if (htfVeto) {
      reason = `${REGIME_LABEL[regime]} ${dir} vetoed by HTF bias ${htfBias.toFixed(2)}`;
    } else if ((dir === "long" && !pb.allowLong) || (dir === "short" && !pb.allowShort)) {
      reason = `${REGIME_LABEL[regime]} [${pb.id}] forbids ${dir} entries`;
    } else {
      action = dir;
      const top = [...factors].sort((x, y) => Math.abs(y.value * y.weight) - Math.abs(x.value * x.weight))[0];
      reason = `${REGIME_LABEL[regime]} ${dir} [${pb.id}] | score ${score.toFixed(2)} | ADX ${adxV.toFixed(1)} | vol ${volRatio.toFixed(1)}x | lead: ${top.name}`;
    }
  }

  return {
    coin, time, price, score, action, regime, playbook: pb.id,
    riskMultiplier: pb.riskMultiplier, stopAtrMult: pb.stopAtrMult, takeAtrMult: pb.takeAtrMult,
    volRatio, atr: a, factors, reason,
  };
}

