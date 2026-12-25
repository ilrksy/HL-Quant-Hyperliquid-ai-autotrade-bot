import type { ExamPeriodView, ExamSummary } from "../shared/types";
import { backtest, DEFAULT_FUNDING_RATE_PER_HOUR } from "./backtest";
import { defaultRiskParams, toUtcDateKey, type RiskParams } from "./risk";
import { defaultStrategyParams, evaluate, MIN_BARS, REGIME_LABEL, type StrategyParams } from "./strategy";
import type { Candle } from "./types";

// deterministic config fingerprint so the exam gate invalidates stale exams after strategy/risk edits
export function examConfigHash(strategy: StrategyParams, risk: RiskParams): string {
  const payload = JSON.stringify({ strategy, risk });
  let h = 2166136261;
  for (let i = 0; i < payload.length; i++) {
    h ^= payload.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

// options for the rolling walk-forward exam
export interface WalkForwardOptions {
  interval?: string;
  folds?: number;
  equity?: number;
  coinMaxLeverage?: number;
  slippage?: number;
  fundingRatePerHour?: number;
  htfMs?: number;
  strategy?: StrategyParams;
  risk?: RiskParams;
  strictEveryPeriod?: boolean;
  tuneGrid?: boolean;
  evaluator?: typeof evaluate;
}

// compact parameter grid tuned ONLY on each period's in-sample train stretch
const TUNE_GRID: { entryThreshold: number; adxTrend: number }[] = [
  { entryThreshold: 0.42, adxTrend: 18 },
  { entryThreshold: 0.5, adxTrend: 22 },
  { entryThreshold: 0.58, adxTrend: 26 },
  { entryThreshold: 0.45, adxTrend: 25 },
];

// formats every out-of-sample period into a single readable markdown table
export function formatExamTable(periods: ExamPeriodView[]): string {
  const header = [
    "| Period | Test Window (UTC) | Tuned (thr/adx) | Bot Ret | B&H Ret | Bot DD | B&H DD | Trades | Costs (Fee+Fund) | Regimes | Verdict |",
    "|---:|---|---|---:|---:|---:|---:|---:|---:|---|---|",
  ];
  const rows = periods.map((p) => {
    const win = `${toUtcDateKey(p.testFrom)}..${toUtcDateKey(p.testTo)}`;
    const tuned = `${p.tunedParams.entryThreshold.toFixed(2)}/${p.tunedParams.adxTrend}`;
    const botRet = `${p.botReturnPct >= 0 ? "+" : ""}${p.botReturnPct.toFixed(2)}%`;
    const bhRet = `${p.benchmarkReturnPct >= 0 ? "+" : ""}${p.benchmarkReturnPct.toFixed(2)}%`;
    const costs = `$${(p.feesUsd + p.fundingUsd).toFixed(3)}`;
    const regs = p.regimesSeen.map((r) => REGIME_LABEL[r]).join(", ") || "—";
    const verdict = p.passed ? "PASS" : "FAIL";
    return `| ${p.period} | ${win} | ${tuned} | ${botRet} | ${bhRet} | ${p.botMaxDrawdownPct.toFixed(2)}% | ${p.benchmarkMaxDrawdownPct.toFixed(2)}% | ${p.trades} | ${costs} | ${regs} | ${verdict} |`;
  });
  return [...header, ...rows].join("\n");
}

// rolling walk-forward exam: tune on one stretch, test on the next unseen stretch, never peek ahead
export function runWalkForwardExam(coin: string, candles: Candle[], opts: WalkForwardOptions = {}): ExamSummary {
  const risk = opts.risk ?? defaultRiskParams;
  const baseStrategy = opts.strategy ?? defaultStrategyParams;
  const equity = opts.equity ?? 100;
  const folds = Math.max(1, Math.min(12, Math.round(opts.folds ?? 4)));
  const interval = opts.interval ?? "15m";
  const htfMs = opts.htfMs ?? 3_600_000;
  const fundingRate = opts.fundingRatePerHour ?? DEFAULT_FUNDING_RATE_PER_HOUR;
  const evalFn = opts.evaluator ?? evaluate;
  const tuneGrid = opts.tuneGrid ?? true;
  const hash = examConfigHash(baseStrategy, risk);
  const now = Date.now();

  // Need warm-up + train + at least 40 test bars per fold
  const minTestBars = 40;
  const minTotal = MIN_BARS + minTestBars * 2;
  if (candles.length < minTotal) {
    const reason = `insufficient history for walk-forward exam (${candles.length} bars < minimum ${minTotal})`;
    return {
      coin, interval, evaluatedAt: now, configHash: hash, passed: false, reasons: [reason],
      totalBotReturnPct: 0, totalBenchmarkReturnPct: 0, maxBotDrawdownPct: 0, maxBenchmarkDrawdownPct: 0,
      totalTrades: 0, totalFeesUsd: 0, totalFundingUsd: 0, periodsPassed: 0, periodsTotal: 0,
      periods: [], tableMarkdown: formatExamTable([]),
    };
  }

  // Reserve initial train slice (at least MIN_BARS + 80 bars), split remaining bars into `effectiveFolds` test windows
  const initialTrainEnd = Math.max(MIN_BARS + 80, Math.floor(candles.length * 0.35));
  const oosBars = candles.length - initialTrainEnd;
  const effectiveFolds = Math.max(1, Math.min(folds, Math.floor(oosBars / minTestBars)));
  const testLen = Math.floor(oosBars / effectiveFolds);
  const trainWindowBars = Math.max(MIN_BARS + 80, testLen * 2);

  const periods: ExamPeriodView[] = [];
  let compoundedBot = 1;
  let compoundedBench = 1;
  let maxBotDD = 0;
  let maxBenchDD = 0;
  let totalTrades = 0;
  let totalFees = 0;
  let totalFunding = 0;

  // Candidate configs: user's current settings plus compact grid
  const candidates: { entryThreshold: number; adxTrend: number }[] = tuneGrid
    ? [{ entryThreshold: baseStrategy.entryThreshold, adxTrend: baseStrategy.adxTrend }, ...TUNE_GRID]
    : [{ entryThreshold: baseStrategy.entryThreshold, adxTrend: baseStrategy.adxTrend }];

  for (let f = 0; f < effectiveFolds; f++) {
    const testStart = initialTrainEnd + f * testLen;
    const testEnd = f === effectiveFolds - 1 ? candles.length : testStart + testLen;
    if (testEnd - testStart < 20) break;

    // 1) Tune STRICTLY on historical bars before testStart — zero peeking into [testStart..testEnd)
    const trainStart = Math.max(0, testStart - trainWindowBars);
    const trainSlice = candles.slice(trainStart, testStart);
    let bestParams = candidates[0];
    let bestScore = -Infinity;

    if (trainSlice.length > MIN_BARS + 20) {
      for (const cand of candidates) {
        const sp: StrategyParams = { ...baseStrategy, entryThreshold: cand.entryThreshold, adxTrend: cand.adxTrend };
        const tr = backtest(coin, trainSlice, {
          equity, coinMaxLeverage: opts.coinMaxLeverage, slippage: opts.slippage,
          fundingRatePerHour: fundingRate, htfMs, strategy: sp, risk, evaluator: evalFn,
        });
        // Risk-adjusted training score: reward net return after costs, penalize drawdown heavily
        const score = tr.returnPct - tr.maxDrawdownPct * 1.25 + (tr.trades.length > 0 ? Math.min(2, tr.sharpe * 0.5) : -0.5);
        if (score > bestScore) {
          bestScore = score;
          bestParams = cand;
        }
      }
    }

    // 2) Test ONCE on unseen [testStart..testEnd), passing only past warm-up prefix before testStart
    const warmupOffset = Math.max(0, testStart - MIN_BARS - 20);
    const testSlice = candles.slice(warmupOffset, testEnd);
    const localStartIdx = testStart - warmupOffset;
    const tunedStrategy: StrategyParams = { ...baseStrategy, entryThreshold: bestParams.entryThreshold, adxTrend: bestParams.adxTrend };

    const res = backtest(coin, testSlice, {
      equity, coinMaxLeverage: opts.coinMaxLeverage, slippage: opts.slippage,
      fundingRatePerHour: fundingRate, htfMs, startIndex: localStartIdx,
      strategy: tunedStrategy, risk, evaluator: evalFn,
    });

    const beatReturn = res.returnPct > res.benchmarkReturnPct;
    const smallerDrawdown = res.benchmarkMaxDrawdownPct > 0
      ? res.maxDrawdownPct < res.benchmarkMaxDrawdownPct
      : res.maxDrawdownPct <= 0;
    const withinShield = res.maxDrawdownPct <= risk.maxDrawdownPct * 100 + 1e-6;
    const periodPassed = beatReturn && smallerDrawdown && withinShield;

    compoundedBot *= 1 + res.returnPct / 100;
    compoundedBench *= 1 + res.benchmarkReturnPct / 100;
    maxBotDD = Math.max(maxBotDD, res.maxDrawdownPct);
    maxBenchDD = Math.max(maxBenchDD, res.benchmarkMaxDrawdownPct);
    totalTrades += res.trades.length;
    totalFees += res.totalFees;
    totalFunding += res.totalFunding;

    periods.push({
      period: f + 1,
      trainFrom: trainSlice[0]?.t ?? candles[0].t,
      trainTo: trainSlice[trainSlice.length - 1]?.t ?? candles[testStart - 1].t,
      testFrom: candles[testStart].t,
      testTo: candles[testEnd - 1].t,
      tunedParams: bestParams,
      botReturnPct: res.returnPct,
      benchmarkReturnPct: res.benchmarkReturnPct,
      botMaxDrawdownPct: res.maxDrawdownPct,
      benchmarkMaxDrawdownPct: res.benchmarkMaxDrawdownPct,
      trades: res.trades.length,
      winRate: res.winRate,
      profitFactor: Number.isFinite(res.profitFactor) ? res.profitFactor : res.trades.length ? 99 : 0,
      feesUsd: res.totalFees,
      fundingUsd: res.totalFunding,
      regimesSeen: res.regimesSeen,
      beatReturn,
      smallerDrawdown,
      passed: periodPassed,
    });
  }

  const totalBotReturnPct = (compoundedBot - 1) * 100;
  const totalBenchmarkReturnPct = (compoundedBench - 1) * 100;
  const periodsPassed = periods.filter((p) => p.passed).length;
  const periodsTotal = periods.length;
  const reasons: string[] = [];

  if (periodsTotal === 0) {
    reasons.push("no out-of-sample test periods could be formed");
  } else {
    if (!(totalBotReturnPct > totalBenchmarkReturnPct)) {
      reasons.push(`out-of-sample return ${totalBotReturnPct.toFixed(2)}% did not beat buy-and-hold ${totalBenchmarkReturnPct.toFixed(2)}% after fees & funding`);
    }
    const ddOk = maxBenchDD > 0 ? maxBotDD < maxBenchDD : maxBotDD <= 0;
    if (!ddOk) {
      reasons.push(`bot max drawdown ${maxBotDD.toFixed(2)}% was not smaller than benchmark ${maxBenchDD.toFixed(2)}%`);
    }
    if (maxBotDD > risk.maxDrawdownPct * 100 + 1e-6) {
      reasons.push(`bot max drawdown ${maxBotDD.toFixed(2)}% exceeded Shield limit ${(risk.maxDrawdownPct * 100).toFixed(0)}%`);
    }
    const minPeriods = opts.strictEveryPeriod ? periodsTotal : Math.ceil(periodsTotal / 2);
    if (periodsPassed < minPeriods) {
      reasons.push(`only ${periodsPassed}/${periodsTotal} unseen periods passed (need >= ${minPeriods} so results are not a lucky fluke)`);
    }
  }

  return {
    coin,
    interval,
    evaluatedAt: now,
    configHash: hash,
    passed: reasons.length === 0,
    reasons,
    totalBotReturnPct,
    totalBenchmarkReturnPct,
    maxBotDrawdownPct: maxBotDD,
    maxBenchmarkDrawdownPct: maxBenchDD,
    totalTrades,
    totalFeesUsd: totalFees,
    totalFundingUsd: totalFunding,
    periodsPassed,
    periodsTotal,
    periods,
    tableMarkdown: formatExamTable(periods),
  };
}
