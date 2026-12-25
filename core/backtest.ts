import type { Candle, PlaybookId, Position, Regime, TradeRecord } from "./types";
import { evaluate, MIN_BARS, resample, type StrategyParams, defaultStrategyParams } from "./strategy";
import { defaultRiskParams, riskGate, sizePosition, trailStop, utcDayIndex, type RiskParams } from "./risk";

// baseline hourly perp funding cost (~0.01% per 8h) used conservatively when historical funding series is absent
export const DEFAULT_FUNDING_RATE_PER_HOUR = 0.0000125;

// summary statistics shown in the backtest tab, walk-forward exam and cli
export interface BacktestResult {
  coin: string;
  startEquity: number;
  endEquity: number;
  returnPct: number;
  benchmarkReturnPct: number;
  benchmarkMaxDrawdownPct: number;
  trades: TradeRecord[];
  winRate: number;
  profitFactor: number;
  maxDrawdownPct: number;
  totalFees: number;
  totalFunding: number;
  regimesSeen: Regime[];
  avgR: number;
  sharpe: number;
  equityCurve: { t: number; equity: number }[];
  bars: number;
}

// buy-and-hold return and max drawdown over candles[startIdx..end] for honest benchmark comparison
export function benchmarkMetrics(candles: Candle[], startIdx = 0): { returnPct: number; maxDrawdownPct: number } {
  const s = Math.max(0, Math.min(startIdx, candles.length - 1));
  if (candles.length - s < 2) return { returnPct: 0, maxDrawdownPct: 0 };
  const first = candles[s].c;
  const lastPx = candles[candles.length - 1].c;
  if (!(first > 0)) return { returnPct: 0, maxDrawdownPct: 0 };
  let peak = first;
  let mdd = 0;
  for (let i = s; i < candles.length; i++) {
    const px = candles[i].c;
    if (px > peak) peak = px;
    if (peak > 0) mdd = Math.max(mdd, (peak - px) / peak);
  }
  return { returnPct: (lastPx / first - 1) * 100, maxDrawdownPct: mdd * 100 };
}

// pessimistic bar-by-bar replay of the live 4-regime strategy with fees, slippage and funding before real money
export function backtest(
  coin: string,
  candles: Candle[],
  opts: {
    equity?: number;
    coinMaxLeverage?: number;
    slippage?: number;
    fundingRatePerHour?: number;
    signedFunding?: boolean;
    htfMs?: number;
    startIndex?: number;
    strategy?: StrategyParams;
    risk?: RiskParams;
    evaluator?: typeof evaluate;
  } = {},
): BacktestResult {
  const r = opts.risk ?? defaultRiskParams;
  const sp = opts.strategy ?? defaultStrategyParams;
  const evalFn = opts.evaluator ?? evaluate;
  const slip = opts.slippage ?? r.slippage ?? 0.0003;
  const fundingRate = opts.fundingRatePerHour ?? DEFAULT_FUNDING_RATE_PER_HOUR;
  const signedFunding = opts.signedFunding ?? false;
  const htfMs = opts.htfMs ?? 3_600_000;
  const start = opts.equity ?? 10;
  const startIdx = Math.max(MIN_BARS, opts.startIndex ?? MIN_BARS);

  let equity = start;
  let peak = start;
  let dayStart = start;
  let day = -1;
  let pos: (Position & { regime?: Regime; playbook?: PlaybookId }) | null = null;
  let cooldownUntil = 0;
  let halted = false;
  let totalFees = 0;
  let totalFunding = 0;
  const regimes = new Set<Regime>();
  const trades: TradeRecord[] = [];
  const curve: { t: number; equity: number }[] = [];
  const htfAll = resample(candles, htfMs);
  let htfIdx = 0;

  const close = (exitPx: number, t: number, why: string) => {
    if (!pos) return;
    const dir = pos.side === "long" ? 1 : -1;
    const fees = (pos.entryPx + exitPx) * pos.size * r.takerFee;
    const holdHours = Math.max(0, (t - pos.openedAt) / 3_600_000);
    const avgNotional = ((pos.entryPx + exitPx) / 2) * pos.size;
    // Conservative funding by default: both sides pay carry unless explicit signed funding is supplied
    const funding = avgNotional * holdHours * (signedFunding ? fundingRate * dir : Math.abs(fundingRate));
    const pnl = (exitPx - pos.entryPx) * dir * pos.size - fees - funding;
    equity += pnl;
    totalFees += fees;
    totalFunding += funding;
    const riskDist = Math.abs(pos.entryPx - pos.initialStopPx) * pos.size;
    trades.push({
      id: `${coin}-${trades.length}`, coin, side: pos.side, size: pos.size, entryPx: pos.entryPx, exitPx,
      pnl, fees, funding, rMultiple: riskDist > 0 ? pnl / riskDist : 0, openedAt: pos.openedAt, closedAt: t,
      entryReason: pos.reason, exitReason: why, regime: pos.regime, playbook: pos.playbook,
    });
    if (pnl < 0) cooldownUntil = t + r.cooldownMin * 60_000;
    pos = null;
  };

  for (let i = startIdx; i < candles.length - 1; i++) {
    const bar = candles[i];
    const d = utcDayIndex(bar.t);
    if (d !== day) { day = d; dayStart = equity; }

    if (pos) {
      const isLong = pos.side === "long";
      const hitStop = isLong ? bar.l <= pos.stopPx : bar.h >= pos.stopPx;
      const hitTake = isLong ? bar.h >= pos.takePx : bar.l <= pos.takePx;
      if (hitStop) close(pos.stopPx * (isLong ? 1 - slip : 1 + slip), bar.t, "stop");
      else if (hitTake) close(pos.takePx, bar.t, "take-profit");
    }

    // Emergency brake check on every bar, including open unrealized drawdown
    const openUpnl = pos ? (bar.c - pos.entryPx) * (pos.side === "long" ? 1 : -1) * pos.size : 0;
    const markEquity = equity + openUpnl;
    if (peak > 0 && (peak - markEquity) / peak >= r.maxDrawdownPct) {
      if (pos) close(bar.c * (pos.side === "long" ? 1 - slip : 1 + slip), bar.t, "kill switch");
      halted = true;
    }

    while (htfIdx < htfAll.length && htfAll[htfIdx].t + htfMs <= bar.t + 1) htfIdx++;
    const window = candles.slice(Math.max(0, i - 400), i + 1);
    const htf = htfAll.slice(Math.max(0, htfIdx - 200), htfIdx);
    const sig = evalFn(coin, window, htf, {}, sp);
    regimes.add(sig.regime);

    if (pos) {
      // Free-fall protection: never hold an open long blindly through a crash cascade
      if (pos.side === "long" && sig.regime === "free_fall") {
        close(candles[i + 1].o * (1 - slip), candles[i + 1].t, "free_fall protection");
      } else {
        pos.stopPx = trailStop(pos.side, pos.entryPx, pos.initialStopPx, pos.stopPx, bar.c, sig.atr || 0, r);
        const opposite = (pos.side === "long" && sig.action === "short") || (pos.side === "short" && sig.action === "long");
        if (opposite) close(candles[i + 1].o * (pos.side === "long" ? 1 - slip : 1 + slip), candles[i + 1].t, "signal reversal");
      }
    } else if (!halted && sig.action !== "flat" && bar.t >= cooldownUntil) {
      const gate = riskGate({ equity, peakEquity: peak, dayStartEquity: dayStart, openPositions: 0 }, r);
      if (gate.ok) {
        const next = candles[i + 1];
        const px = next.o * (sig.action === "long" ? 1 + slip : 1 - slip);
        const effRisk: RiskParams = {
          ...r,
          riskPerTradePct: r.riskPerTradePct * sig.riskMultiplier,
          stopAtr: r.stopAtr * sig.stopAtrMult,
          takeAtr: r.takeAtr * sig.takeAtrMult,
        };
        const s = sizePosition(equity, px, sig.atr, sig.action, opts.coinMaxLeverage ?? 20, effRisk);
        if (s.ok) {
          pos = {
            coin, side: sig.action, size: s.size, entryPx: px, stopPx: s.stopPx, takePx: s.takePx,
            initialStopPx: s.stopPx, leverage: s.leverage, openedAt: next.t, reason: sig.reason,
            regime: sig.regime, playbook: sig.playbook,
          };
        }
      }
    }
    peak = Math.max(peak, equity);
    curve.push({ t: bar.t, equity });
    if (equity <= 0 || halted) break;
  }
  const lastBar = candles[candles.length - 1];
  if (pos && lastBar) close(lastBar.c * (pos.side === "long" ? 1 - slip : 1 + slip), lastBar.t, "end of data");

  const wins = trades.filter((t) => t.pnl > 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -trades.filter((t) => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0);
  let pk = start;
  let mdd = 0;
  for (const p of curve) { pk = Math.max(pk, p.equity); mdd = Math.max(mdd, pk > 0 ? (pk - p.equity) / pk : 0); }
  // Include final closed equity in drawdown calculation
  pk = Math.max(pk, equity);
  if (pk > 0) mdd = Math.max(mdd, (pk - equity) / pk);

  const rets = trades.map((t) => t.rMultiple);
  const mean = rets.reduce((s, x) => s + x, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length || 1));
  const bench = benchmarkMetrics(candles, startIdx);

  return {
    coin, startEquity: start, endEquity: equity, returnPct: (equity / start - 1) * 100,
    benchmarkReturnPct: bench.returnPct, benchmarkMaxDrawdownPct: bench.maxDrawdownPct,
    trades, winRate: trades.length ? wins.length / trades.length : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
    maxDrawdownPct: mdd * 100, totalFees, totalFunding, regimesSeen: [...regimes],
    avgR: mean, sharpe: sd > 0 ? (mean / sd) * Math.sqrt(trades.length) : 0,
    equityCurve: curve.filter((_, i) => i % 6 === 0), bars: Math.max(0, candles.length - startIdx),
  };
}
