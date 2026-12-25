import { useEffect, useState } from "react";
import { api, type AppState, type BacktestResponse } from "../api";
import { LineChart, PriceChart, type Tf } from "../components/Chart";
import { MarketList } from "../components/MarketList";
import { OrderBook } from "../components/OrderBook";
import { OrderTicket } from "../components/OrderTicket";
import { compact, dateTime, pct, px, susd, tone, usd } from "../fmt";
import { loadMarkets, type MarketRow } from "../hl";
import { refreshNow } from "../live";
import { Field, Icon, Modal, Seg, Stat, Tabs, useAction } from "../ui";

// market universe refreshed every few seconds straight from hyperliquid
function useMarkets(testnet: boolean): MarketRow[] {
  const [m, setM] = useState<MarketRow[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => loadMarkets(testnet).then((x) => alive && setM(x)).catch(() => undefined);
    load();
    const id = setInterval(load, 5000);
    return () => { alive = false; clearInterval(id); };
  }, [testnet]);
  return m;
}

// exchange-style terminal: markets, chart, book, ticket and account drawer
export function Trade({ s }: { s: AppState }) {
  const markets = useMarkets(s.testnet);
  const [coin, setCoin] = useState(() => localStorage.getItem("hlq.coin") ?? "BTC");
  const [tf, setTf] = useState<Tf>(() => (localStorage.getItem("hlq.tf") as Tf) ?? "15m");
  const [limitHint, setLimitHint] = useState<number | null>(null);
  const [picker, setPicker] = useState(false);
  useEffect(() => { localStorage.setItem("hlq.coin", coin); }, [coin]);
  useEffect(() => { localStorage.setItem("hlq.tf", tf); }, [tf]);
  const m = markets.find((x) => x.name === coin);
  const a = s.account;
  const pos = a?.positions.find((p) => p.coin === coin);

  return (
    <div className="trade">
      <div className="t-mkt"><MarketList markets={markets} selected={coin} onSelect={setCoin} botCoins={s.universe} /></div>
      <div className="t-chart">
        <div className="chart-head">
          <button className="coin-btn sym" onClick={() => setPicker(true)} title="Change market">{coin}-USD <Icon name="down" size={12} /></button>
          <span className={`last ${tone(m?.change ?? 0)}`}>{px(m?.mark)}</span>
          <div className="hstat"><span className="k">24h change</span><span className={`v ${tone(m?.change ?? 0)}`}>{pct(m?.change ?? 0)}</span></div>
          <div className="hstat"><span className="k">Funding / 1h</span><span className={`v ${tone(-(m?.funding ?? 0))}`}>{((m?.funding ?? 0) * 100).toFixed(4)}%</span></div>
          <div className="hstat"><span className="k">Open interest</span><span className="v">${compact(m?.openInterest ?? 0)}</span></div>
          <div className="hstat"><span className="k">24h volume</span><span className="v">${compact(m?.volume ?? 0)}</span></div>
          <div className="hstat"><span className="k">Max leverage</span><span className="v">{m?.maxLeverage ?? "—"}x</span></div>
          {s.signals[coin] && (
            <div className="hstat"><span className="k">Bot signal</span>
              <span className={`v ${s.signals[coin].action === "long" ? "up" : s.signals[coin].action === "short" ? "down" : "muted"}`}>{s.signals[coin].action} {s.signals[coin].score.toFixed(2)}</span>
            </div>
          )}
        </div>
        <PriceChart coin={coin} testnet={s.testnet} tf={tf} onTf={setTf} position={pos} fills={a?.fills ?? []} />
      </div>
      <div className="t-book"><OrderBook coin={coin} testnet={s.testnet} onPrice={setLimitHint} /></div>
      <div className="t-ticket">
        <div className="panel-h"><span className="t hl">Manual order</span>{s.mode === "live" && <span className="badge bad right">real funds</span>}</div>
        <OrderTicket market={m} available={a?.available ?? 0} limitHint={limitHint} live={s.mode === "live"} />
      </div>
      <div className="t-bottom"><Drawer s={s} coin={coin} /></div>
      {picker && (
        <Modal title="Select market" onClose={() => setPicker(false)}>
          <div style={{ height: "60dvh", display: "flex", flexDirection: "column", margin: "-12px" }}>
            <MarketList autoFocus markets={markets} selected={coin} onSelect={(c) => { setCoin(c); setPicker(false); }} botCoins={s.universe} />
          </div>
        </Modal>
      )}
    </div>
  );
}

// positions, orders, fills and backtest tabs under the chart
function Drawer({ s, coin }: { s: AppState; coin: string }) {
  const [tab, setTab] = useState<"pos" | "ord" | "fill" | "bt">("pos");
  const a = s.account;
  const { busy, run } = useAction();
  return (
    <>
      <Tabs value={tab} onChange={setTab} tabs={[["pos", "Positions", a?.positions.length], ["ord", "Open orders", a?.orders.length], ["fill", "Fills"], ["bt", "Backtest"]]} />
      <div className="scroll" style={{ flex: 1 }}>
        {tab === "pos" && (!a?.positions.length ? <div className="empty">No open positions</div> : (
          <table>
            <thead><tr><th>Market</th><th>Size</th><th>Value</th><th>Entry</th><th>Mark</th><th>PnL (ROE)</th><th>Liq.</th><th>TP / SL</th><th>Owner</th><th /></tr></thead>
            <tbody>
              {a.positions.map((p) => {
                const margin = (p.entryPx * p.size) / p.leverage;
                return (
                  <tr key={p.coin}>
                    <td><span className={p.side === "long" ? "up" : "down"} style={{ fontFamily: "var(--sans)", fontWeight: 600 }}>{p.coin}</span> <span className="dim">{p.leverage}x {p.side}</span></td>
                    <td>{p.size}</td><td>{usd(p.markPx * p.size)}</td><td>{px(p.entryPx)}</td><td>{px(p.markPx)}</td>
                    <td className={tone(p.unrealizedPnl)}>{susd(p.unrealizedPnl, 3)} ({pct((p.unrealizedPnl / margin) * 100, 1)})</td>
                    <td className="muted">{px(p.liquidationPx)}</td>
                    <td><span className="up">{px(p.takePx)}</span> / <span className="down">{px(p.stopPx)}</span></td>
                    <td>{s.bot.managed[p.coin] ? <span className="badge acc">bot</span> : <span className="badge mut">manual</span>}</td>
                    <td><button className="btn sm" disabled={busy === p.coin} onClick={() => (s.mode !== "live" || confirm(`Close ${p.coin} at market?`)) && run(p.coin, () => api.close(p.coin), `${p.coin} closed`).then(refreshNow)}>Market close</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ))}
        {tab === "ord" && (!a?.orders.length ? <div className="empty">No open orders</div> : (
          <table>
            <thead><tr><th>Time</th><th>Market</th><th>Type</th><th>Side</th><th>Price</th><th>Size</th><th>Reduce only</th><th /></tr></thead>
            <tbody>
              {a.orders.map((o) => (
                <tr key={o.oid}>
                  <td className="muted">{dateTime(o.time)}</td><td>{o.coin}</td><td>{o.type}</td>
                  <td className={o.side === "long" ? "up" : "down"}>{o.side === "long" ? "buy" : "sell"}</td><td>{px(o.px)}</td><td>{o.size}</td>
                  <td className="muted">{o.reduceOnly ? "yes" : ""}</td>
                  <td><button className="btn sm" onClick={() => run(String(o.oid), () => api.cancel(o.coin, o.oid), "Order cancelled").then(refreshNow)}>Cancel</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
        {tab === "fill" && (!a?.fills.length ? <div className="empty">No fills yet</div> : (
          <table>
            <thead><tr><th>Time</th><th>Market</th><th>Direction</th><th>Price</th><th>Size</th><th>Fee</th><th>Closed PnL</th></tr></thead>
            <tbody>
              {a.fills.map((f, i) => (
                <tr key={`${f.time}-${i}`}>
                  <td className="muted">{dateTime(f.time)}</td><td>{f.coin}</td><td className={f.side === "long" ? "up" : "down"}>{f.dir}</td>
                  <td>{px(f.px)}</td><td>{f.size}</td><td className="muted">{usd(f.fee, 4)}</td><td className={tone(f.closedPnl)}>{f.closedPnl ? susd(f.closedPnl, 4) : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ))}
        {tab === "bt" && <Backtest coin={coin} />}
      </div>
    </>
  );
}

// runs either a single replay or the rolling walk-forward exam on real exchange history
function Backtest({ coin: initial }: { coin: string }) {
  const [coin, setCoin] = useState(initial);
  const [interval, setIntervalV] = useState("15m");
  const [days, setDays] = useState(30);
  const [equity, setEquity] = useState(100);
  const [folds, setFolds] = useState(4);
  const [res, setRes] = useState<BacktestResponse | null>(null);
  const [exam, setExam] = useState<Awaited<ReturnType<typeof api.exam>> | null>(null);
  const { busy, run } = useAction();
  useEffect(() => setCoin(initial), [initial]);
  return (
    <div className="pad col gap-12">
      <div className="row wrap" style={{ alignItems: "flex-end" }}>
        <Field label="Market"><input className="input" style={{ width: 100 }} value={coin} onChange={(e) => setCoin(e.target.value)} /></Field>
        <Field label="Interval"><Seg value={interval} onChange={setIntervalV} options={["1m", "5m", "15m"]} /></Field>
        <Field label="Days"><input className="input" style={{ width: 72 }} type="number" value={days} onChange={(e) => setDays(Number(e.target.value))} /></Field>
        <Field label="Start equity"><input className="input" style={{ width: 84 }} type="number" value={equity} onChange={(e) => setEquity(Number(e.target.value))} /></Field>
        <Field label="Exam folds"><input className="input" style={{ width: 64 }} type="number" value={folds} onChange={(e) => setFolds(Number(e.target.value))} /></Field>
        <button className="btn primary" disabled={!!busy} onClick={() => run("exam", () => api.exam(coin, interval, days, equity, folds)).then((r) => { if (r) { setExam(r); setRes(null); refreshNow(); } })}>{busy === "exam" ? "Testing…" : "Run Walk-Forward Exam"}</button>
        <button className="btn" disabled={!!busy} onClick={() => run("bt", () => api.backtest(coin, interval, days, equity)).then((r) => { if (r) { setRes(r); setExam(null); } })}>{busy === "bt" ? "Running…" : "Single backtest"}</button>
        <span className="dim tiny grow" style={{ minWidth: 220 }}>Walk-Forward Exam tunes on each historical stretch and tests on the next unseen stretch with fees, slippage &amp; funding against Buy &amp; Hold. Never peeks ahead.</span>
      </div>

      {exam && (
        <div className="col gap-12">
          <div className={`msg ${exam.passed ? "ok" : "err"}`}>
            <b>{exam.passed ? "EXAM PASSED — cleared to trade" : "EXAM FAILED — REFUSING TO TRADE"}</b>{" "}
            <span className="dim">({exam.coin} {exam.interval} · {exam.periodsPassed}/{exam.periodsTotal} unseen periods passed)</span>
            {exam.reasons.map((r, i) => <div key={i} className="small">• {r}</div>)}
          </div>
          <div className="stats">
            <Stat k="Bot OOS return" v={pct(exam.totalBotReturnPct)} tone={tone(exam.totalBotReturnPct)} s={`B&H ${pct(exam.totalBenchmarkReturnPct)}`} />
            <Stat k="Bot max DD" v={`${exam.maxBotDrawdownPct.toFixed(2)}%`} tone="down" s={`B&H DD ${exam.maxBenchmarkDrawdownPct.toFixed(2)}%`} />
            <Stat k="Periods passed" v={`${exam.periodsPassed}/${exam.periodsTotal}`} tone={exam.passed ? "up" : "down"} />
            <Stat k="Trades" v={exam.totalTrades} s={`costs $${(exam.totalFeesUsd + exam.totalFundingUsd).toFixed(3)}`} />
          </div>
          <table>
            <thead><tr><th>#</th><th className="l">Test window (UTC)</th><th>Tuned</th><th>Bot ret</th><th>B&amp;H ret</th><th>Bot DD</th><th>B&amp;H DD</th><th>Trades</th><th>Costs</th><th className="l">Regimes</th><th>Verdict</th></tr></thead>
            <tbody>
              {exam.periods.map((p) => (
                <tr key={p.period}>
                  <td>{p.period}</td>
                  <td className="l muted small">{new Date(p.testFrom).toISOString().slice(0, 10)} → {new Date(p.testTo).toISOString().slice(0, 10)}</td>
                  <td className="muted small">{p.tunedParams.entryThreshold.toFixed(2)}/{p.tunedParams.adxTrend}</td>
                  <td className={tone(p.botReturnPct)}>{pct(p.botReturnPct)}</td>
                  <td className={tone(p.benchmarkReturnPct)}>{pct(p.benchmarkReturnPct)}</td>
                  <td className="down">{p.botMaxDrawdownPct.toFixed(2)}%</td>
                  <td className="muted">{p.benchmarkMaxDrawdownPct.toFixed(2)}%</td>
                  <td>{p.trades}</td>
                  <td className="muted">${(p.feesUsd + p.fundingUsd).toFixed(3)}</td>
                  <td className="l muted small">{p.regimesSeen.join(", ")}</td>
                  <td><span className={`badge ${p.passed ? "ok" : "bad"}`}>{p.passed ? "PASS" : "FAIL"}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {res && (
        <>
          <div className="stats">
            <Stat k="Return" v={pct(res.returnPct)} tone={tone(res.returnPct)} s={`${usd(res.startEquity)} → ${usd(res.endEquity)}`} />
            <Stat k="Buy & Hold" v={pct(res.benchmarkReturnPct)} tone={tone(res.benchmarkReturnPct)} s={`DD ${res.benchmarkMaxDrawdownPct.toFixed(2)}%`} />
            <Stat k="Trades" v={res.trades.length} s={`${res.bars} bars · fees+fund $${(res.totalFees + res.totalFunding).toFixed(3)}`} />
            <Stat k="Win rate" v={`${(res.winRate * 100).toFixed(1)}%`} />
            <Stat k="Profit factor" v={Number.isFinite(res.profitFactor) ? res.profitFactor.toFixed(2) : "∞"} />
            <Stat k="Max drawdown" v={`${res.maxDrawdownPct.toFixed(2)}%`} tone="down" />
          </div>
          <LineChart data={res.equityCurve.map((p) => ({ t: p.t, v: p.equity }))} color="#6aa6f8" height={220} />
          {res.trades.length === 0 && <div className="msg">No trades: the cost, 4-regime and Shield risk filters rejected every setup in this window.</div>}
        </>
      )}
    </div>
  );
}
