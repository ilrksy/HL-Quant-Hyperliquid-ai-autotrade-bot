import { runWalkForwardExam } from "../core/exam";
import { asset, candleHistory, INTERVAL_MS } from "./market";

// command-line walk-forward exam: period-by-period out-of-sample evaluation before risking real money
async function main() {
  const [coin = "BTC", interval = "15m", days = "30", equity = "100", folds = "4"] = process.argv.slice(2);
  const a = await asset(coin.toUpperCase());
  const bars = Math.min(20_000, Math.ceil((Number(days) * 86_400_000) / INTERVAL_MS[interval]) + 250);
  const data = await candleHistory(a.name, interval, bars);
  const res = runWalkForwardExam(a.name, data, {
    interval,
    folds: Number(folds),
    equity: Number(equity),
    coinMaxLeverage: a.maxLeverage,
  });

  console.log(`\nWalk-Forward Exam · ${res.coin} ${res.interval} (${data.length} bars · ${res.periodsTotal} unseen periods)`);
  console.log(`Timestamp: ${new Date(res.evaluatedAt).toISOString()}  Source: Hyperliquid public candleSnapshot\n`);
  console.log(res.tableMarkdown);
  console.log("");
  console.log(
    `Totals: Bot ${res.totalBotReturnPct >= 0 ? "+" : ""}${res.totalBotReturnPct.toFixed(2)}% (DD ${res.maxBotDrawdownPct.toFixed(2)}%)` +
    ` vs Buy & Hold ${res.totalBenchmarkReturnPct >= 0 ? "+" : ""}${res.totalBenchmarkReturnPct.toFixed(2)}% (DD ${res.maxBenchmarkDrawdownPct.toFixed(2)}%)` +
    ` | trades=${res.totalTrades} | fees=$${res.totalFeesUsd.toFixed(3)} | funding=$${res.totalFundingUsd.toFixed(3)}`,
  );
  console.log(`Verdict: ${res.passed ? "PASS — strategy cleared walk-forward exam" : "FAIL — REFUSING TO TRADE"}`);
  if (!res.passed) {
    for (const r of res.reasons) console.log(`  - ${r}`);
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
