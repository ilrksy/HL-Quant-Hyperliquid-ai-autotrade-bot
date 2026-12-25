import { join } from "node:path";
import type { Candle } from "../core/types";
import { config } from "./config";
import { asset, candleHistory, INTERVAL_MS } from "./market";
import { runNightShift } from "./night-shift";
import { SettingsStore } from "./settings";
import { Store } from "./store";

// standalone Night Shift runner for cron/systemd at 02:00: analyzes trades and writes reports/improvements.md
async function main() {
  const store = new Store(join(config.dataDir, "hlq.db"));
  const settings = new SettingsStore(store);
  const s = settings.get();
  const candlesByCoin: Record<string, Candle[]> = {};
  const coin = s.bot.coins[0] ?? "BTC";
  try {
    const a = await asset(coin);
    const bars = Math.min(4000, Math.ceil((14 * 86_400_000) / INTERVAL_MS[s.bot.interval]) + 250);
    candlesByCoin[a.name] = await candleHistory(a.name, s.bot.interval, bars);
  } catch {
    // Offline or exchange unreachable: Night Shift still reviews real logged trades and labels proposals untested
  }
  const report = runNightShift({ store, settings, mode: config.mode, candlesByCoin });
  console.log(`Night Shift complete: ${report.summary.summary}`);
  console.log(`Report saved to: ${report.summary.reportPath} (NO changes applied automatically)`);
  store.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
