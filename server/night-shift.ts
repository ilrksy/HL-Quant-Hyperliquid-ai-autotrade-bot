import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { runWalkForwardExam } from "../core/exam";
import { toUtcDateKey } from "../core/risk";
import type { Candle } from "../core/types";
import type { DeepPartial, NightShiftSummary, Settings, TradeView } from "../shared/types";
import type { Bus } from "./bus";
import type { Company } from "./company/company";
import { formatPlainEnglishRules, sanitize, type SettingsStore } from "./settings";
import type { Store } from "./store";

// one candidate improvement produced by Night Shift — never applied automatically
export interface NightShiftProposal {
  id: string;
  title: string;
  finding: string;
  patch: DeepPartial<Settings>;
  testResult: {
    tested: boolean;
    coin?: string;
    baselineReturnPct?: number;
    candidateReturnPct?: number;
    baselineMaxDdPct?: number;
    candidateMaxDdPct?: number;
    baselineExamPassed?: boolean;
    candidateExamPassed?: boolean;
    note: string;
  };
}

// full output returned by runNightShift
export interface NightShiftReport {
  summary: NightShiftSummary;
  proposals: NightShiftProposal[];
  markdown: string;
}

// inputs to the nightly post-mortem runner
export interface NightShiftOptions {
  store: Store;
  settings: SettingsStore;
  mode: "paper" | "live";
  rootDir?: string;
  reportPath?: string;
  candlesByCoin?: Record<string, Candle[]>;
  bus?: Bus;
  company?: Company;
  now?: number;
  windowHours?: number;
}

// shallowly merges a settings patch through sanitize without mutating live settings
function previewSettings(current: Settings, patch: DeepPartial<Settings>): Settings {
  return sanitize({
    ...current,
    bot: { ...current.bot, ...(patch.bot ?? {}) },
    risk: { ...current.risk, ...(patch.risk ?? {}) },
    strategy: { ...current.strategy, ...(patch.strategy ?? {}) },
    leverage: { ...current.leverage, ...(patch.leverage ?? {}) },
    ai: { ...current.ai, ...(patch.ai ?? {}) },
    intel: { ...current.intel, ...(patch.intel ?? {}) },
    nightShift: { ...current.nightShift, ...(patch.nightShift ?? {}) },
    telegram: { ...current.telegram, ...(patch.telegram ?? {}) },
  });
}

// diagnoses concrete failure patterns from real logged trades and events, without inventing any data
function diagnoseProposals(
  trades24h: TradeView[],
  trades7d: TradeView[],
  riskBlocks24h: number,
  current: Settings,
): Omit<NightShiftProposal, "testResult">[] {
  const proposals: Omit<NightShiftProposal, "testResult">[] = [];
  const sample = trades24h.length ? trades24h : trades7d;
  const losers = sample.filter((t) => t.pnl <= 0);
  const grossLoss = -losers.reduce((a, t) => a + t.pnl, 0);
  const totalFees = sample.reduce((a, t) => a + t.fees, 0);

  // 1. Fee / cost drag dominating performance
  if (sample.length >= 2 && (totalFees > grossLoss * 0.35 || sample.every((t) => t.pnl < 0 && Math.abs(t.pnl) <= t.fees * 2.5))) {
    const nextMaxCostR = Math.max(0.08, +(current.risk.maxCostR * 0.75).toFixed(3));
    const nextStopAtr = Math.min(4, +(current.risk.stopAtr + 0.25).toFixed(2));
    proposals.push({
      id: "P1",
      title: "Tighten cost filter & widen stop distance to reduce fee drag",
      finding: `Fees totaled $${totalFees.toFixed(4)} across ${sample.length} trades (gross losses $${grossLoss.toFixed(4)}). Tight stops are letting round-trip fees and slippage consume expectancy.`,
      patch: { risk: { maxCostR: nextMaxCostR, stopAtr: nextStopAtr } },
    });
  }

  // 2. Rapid stop-outs or losing streaks
  const fastStops = losers.filter((t) => /stop/i.test(t.exitReason) && (t.closed - t.opened) < 15 * 60_000);
  let streak = 0;
  let maxLossStreak = 0;
  for (const t of [...sample].reverse()) {
    streak = t.pnl < 0 ? streak + 1 : 0;
    maxLossStreak = Math.max(maxLossStreak, streak);
  }
  if (fastStops.length >= 2 || maxLossStreak >= 3) {
    const nextCooldown = Math.min(180, current.risk.cooldownMin + 15);
    const nextStopAtr = Math.min(4, +(current.risk.stopAtr + 0.2).toFixed(2));
    proposals.push({
      id: "P2",
      title: "Extend post-loss cooldown & give stops slightly more breathing room",
      finding: `Detected ${fastStops.length} rapid stop-out(s) (<15 min hold) and max losing streak of ${maxLossStreak}. Entries are getting whipped out by short-term noise.`,
      patch: { risk: { cooldownMin: nextCooldown, stopAtr: nextStopAtr } },
    });
  }

  // 3. Reversal churn
  const revLosses = losers.filter((t) => /reversal/i.test(t.exitReason));
  if (revLosses.length >= 2) {
    const nextThreshold = Math.min(0.8, +(current.strategy.entryThreshold + 0.08).toFixed(2));
    const nextAdx = Math.min(35, current.strategy.adxTrend + 3);
    proposals.push({
      id: "P3",
      title: "Raise entry conviction threshold to curb signal-reversal churn",
      finding: `${revLosses.length} losing trade(s) closed via signal reversal, indicating marginal entries flipping direction before follow-through.`,
      patch: { strategy: { entryThreshold: nextThreshold, adxTrend: nextAdx } },
    });
  }

  // 4. Ranging / nervous regime bleeding
  const choppyLosses = losers.filter((t) => /ranging|nervous/i.test(t.entryReason));
  if (choppyLosses.length >= 2) {
    const nextNervousVol = Math.max(1.25, +(current.strategy.nervousVolRatio - 0.15).toFixed(2));
    const nextThreshold = Math.min(0.8, +(current.strategy.entryThreshold + 0.05).toFixed(2));
    proposals.push({
      id: "P4",
      title: "Trigger defensive nervous playbook sooner & filter marginal chop",
      finding: `${choppyLosses.length} losing trade(s) originated in ranging/nervous conditions. Tightening volatility sensitivity shifts sizing to 0.5x defensive mode earlier.`,
      patch: { strategy: { nervousVolRatio: nextNervousVol, entryThreshold: nextThreshold } },
    });
  }

  // 5. Risk pressure / Shield blocks or negative 7d net PnL
  const net7d = trades7d.reduce((a, t) => a + t.pnl, 0);
  if (riskBlocks24h >= 2 || (trades7d.length >= 3 && net7d < 0)) {
    const nextRiskPct = Math.max(0.005, +(current.risk.riskPerTradePct * 0.75).toFixed(4));
    proposals.push({
      id: "P5",
      title: "Trim risk per trade while expectancy is under pressure",
      finding: `Shield/audit raised ${riskBlocks24h} alert(s) in the last 24h and 7-day net PnL is ${net7d >= 0 ? "+" : "-"}$${Math.abs(net7d).toFixed(4)} across ${trades7d.length} trades.`,
      patch: { risk: { riskPerTradePct: nextRiskPct } },
    });
  }

  return proposals;
}

// tests each proposed patch on real candles when provided — never invents backtest numbers
function evaluateProposal(
  proposal: Omit<NightShiftProposal, "testResult">,
  current: Settings,
  candlesByCoin?: Record<string, Candle[]>,
): NightShiftProposal {
  const entries = Object.entries(candlesByCoin ?? {}).filter(([, bars]) => bars.length >= 300);
  if (!entries.length) {
    return {
      ...proposal,
      testResult: {
        tested: false,
        note: "Not backtested (no historical candles supplied for this run). Run `npm run exam` after reviewing to verify on real data.",
      },
    };
  }
  const [coin, bars] = entries[0];
  const candidateSettings = previewSettings(current, proposal.patch);
  const base = runWalkForwardExam(coin, bars, {
    interval: current.bot.interval,
    folds: 3,
    equity: 100,
    strategy: current.strategy,
    risk: current.risk,
    tuneGrid: false,
  });
  const cand = runWalkForwardExam(coin, bars, {
    interval: current.bot.interval,
    folds: 3,
    equity: 100,
    strategy: candidateSettings.strategy,
    risk: candidateSettings.risk,
    tuneGrid: false,
  });
  const dRet = cand.totalBotReturnPct - base.totalBotReturnPct;
  const dDd = cand.maxBotDrawdownPct - base.maxBotDrawdownPct;
  return {
    ...proposal,
    testResult: {
      tested: true,
      coin,
      baselineReturnPct: base.totalBotReturnPct,
      candidateReturnPct: cand.totalBotReturnPct,
      baselineMaxDdPct: base.maxBotDrawdownPct,
      candidateMaxDdPct: cand.maxBotDrawdownPct,
      baselineExamPassed: base.passed,
      candidateExamPassed: cand.passed,
      note: `Walk-forward on ${coin} (${bars.length} real bars): return ${base.totalBotReturnPct.toFixed(2)}% -> ${cand.totalBotReturnPct.toFixed(2)}% (${dRet >= 0 ? "+" : ""}${dRet.toFixed(2)}%), max DD ${base.maxBotDrawdownPct.toFixed(2)}% -> ${cand.maxBotDrawdownPct.toFixed(2)}% (${dDd >= 0 ? "+" : ""}${dDd.toFixed(2)}%), exam ${base.passed ? "PASS" : "FAIL"} -> ${cand.passed ? "PASS" : "FAIL"}.`,
    },
  };
}

// runs the nightly trade post-mortem, writes reports/improvements.md, and applies NOTHING automatically
export function runNightShift(opts: NightShiftOptions): NightShiftReport {
  const now = opts.now ?? Date.now();
  const windowHours = opts.windowHours ?? 24;
  const current = opts.settings.get();
  const relPath = opts.reportPath ?? current.nightShift.reportPath ?? "reports/improvements.md";
  const fullPath = resolve(opts.rootDir ?? process.cwd(), relPath);

  const trades24h = opts.store.trades({ mode: opts.mode, since: now - windowHours * 3_600_000, limit: 500 });
  const trades7d = opts.store.trades({ mode: opts.mode, since: now - 7 * 86_400_000, limit: 2000 });
  const riskEvents = opts.store.events({ cat: "risk", since: now - windowHours * 3_600_000, limit: 100 });
  const auditEvents = opts.store.events({ cat: "audit", level: "warn+", since: now - windowHours * 3_600_000, limit: 100 });
  const blocks = [...riskEvents, ...auditEvents].sort((a, b) => b.ts - a.ts);

  const rawProposals = diagnoseProposals(trades24h, trades7d, blocks.length, current);
  const proposals = rawProposals.map((p) => evaluateProposal(p, current, opts.candlesByCoin));

  const net24h = trades24h.reduce((a, t) => a + t.pnl, 0);
  const wins24h = trades24h.filter((t) => t.pnl > 0).length;
  const fees24h = trades24h.reduce((a, t) => a + t.fees, 0);

  const lines: string[] = [
    `# Night Shift Post-Mortem & Improvement Proposals`,
    "",
    `> **NO CHANGES WERE APPLIED AUTOMATICALLY.** Review every finding and test result below; you decide what to apply via Settings or \`PATCH /api/settings\`.`,
    "",
    `- **Generated (UTC):** ${new Date(now).toISOString()}`,
    `- **Mode:** ${opts.mode.toUpperCase()}`,
    `- **Source:** Local SQLite trade & event journal${Object.keys(opts.candlesByCoin ?? {}).length ? ` + historical candles (${Object.keys(opts.candlesByCoin ?? {}).join(", ")})` : ""}`,
    `- **Window (${windowHours}h):** ${trades24h.length} closed trades | win rate ${trades24h.length ? `${((wins24h / trades24h.length) * 100).toFixed(1)}%` : "n/a"} | net PnL ${net24h >= 0 ? "+" : "-"}$${Math.abs(net24h).toFixed(4)} | fees $${fees24h.toFixed(4)}`,
    `- **Shield & Audit Alerts (${windowHours}h):** ${blocks.length}`,
    "",
    `## 1. Closed Trades Reviewed (Last ${windowHours}h)`,
    "",
  ];

  if (!trades24h.length) {
    lines.push(`No closed trades recorded in the last ${windowHours}h.`);
  } else {
    lines.push("| Closed (UTC) | Coin | Side | Entry | Exit | Net PnL | R | Fees | Hold (min) | Exit Reason |");
    lines.push("|---|---|---|---:|---:|---:|---:|---:|---:|---|");
    for (const t of trades24h) {
      const holdMin = Math.max(0, Math.round((t.closed - t.opened) / 60_000));
      lines.push(
        `| ${new Date(t.closed).toISOString().slice(0, 16)} | ${t.coin} | ${t.side} | ${t.entry.toFixed(4)} | ${t.exit.toFixed(4)} | ${t.pnl >= 0 ? "+" : "-"}$${Math.abs(t.pnl).toFixed(4)} | ${t.r >= 0 ? "+" : ""}${t.r.toFixed(2)}R | $${t.fees.toFixed(4)} | ${holdMin} | ${t.exitReason} |`,
      );
    }
  }

  lines.push("", "## 2. Shield Blocks & Audit Warnings", "");
  if (!blocks.length) {
    lines.push("No Shield blocks or audit warnings in this window.");
  } else {
    for (const e of blocks.slice(0, 15)) {
      lines.push(`- \`${new Date(e.ts).toISOString().slice(11, 19)} UTC\` **[${e.agent}]** ${e.msg}`);
    }
  }

  lines.push("", "## 3. Ready-to-Apply Improvements (Not Applied)", "");
  if (!proposals.length) {
    lines.push("No parameter changes recommended from the current data. Keep gathering real paper/live samples before tuning.");
  } else {
    for (const p of proposals) {
      lines.push(`### ${p.id}: ${p.title}`, "");
      lines.push(`- **What went wrong:** ${p.finding}`);
      lines.push(`- **Test result:** ${p.testResult.note}`);
      lines.push("- **Ready-to-apply `PATCH /api/settings` payload:**");
      lines.push("```json");
      lines.push(JSON.stringify(p.patch, null, 2));
      lines.push("```", "");
    }
  }

  lines.push("## 4. Active Rules Snapshot", "", formatPlainEnglishRules(current, opts.mode), "");

  const markdown = lines.join("\n");
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, markdown, "utf8");

  const summary: NightShiftSummary = {
    at: now,
    reportPath: relPath,
    tradesReviewed: trades24h.length,
    proposalsCount: proposals.length,
    summary: proposals.length
      ? `${trades24h.length} trades reviewed · ${proposals.length} proposal(s) written to ${relPath} (none applied)`
      : `${trades24h.length} trades reviewed · no changes recommended (${relPath})`,
  };
  opts.company?.recordNightShift(summary);
  opts.bus?.log("info", "audit", "auditor", `Night Shift complete: ${summary.summary}`, {
    data: { kind: "night_shift", ...summary },
  });

  return { summary, proposals, markdown };
}

// safely reads the latest Night Shift markdown report if it exists
export function readNightShiftReport(reportPath: string, rootDir = process.cwd()): string | null {
  try {
    return readFileSync(resolve(rootDir, reportPath), "utf8");
  } catch {
    return null;
  }
}

// schedules Night Shift once per UTC day at settings.nightShift.hourUtc (default 02:00 UTC)
export function startNightShiftScheduler(
  settings: SettingsStore,
  run: () => Promise<void>,
): { stop: () => void } {
  let lastRunDay = "";
  const id = setInterval(() => {
    const cfg = settings.get().nightShift;
    if (!cfg.enabled) return;
    const now = new Date();
    const dayKey = toUtcDateKey(now.getTime());
    if (now.getUTCHours() === cfg.hourUtc && lastRunDay !== dayKey) {
      lastRunDay = dayKey;
      void run().catch((e) => console.error("[hl-quant] night shift failed", e));
    }
  }, 60_000);
  id.unref();
  return { stop: () => clearInterval(id) };
}
