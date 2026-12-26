// Volatility Compression Expansion. Deterministic bars-replay/v1 entry.
// Waits for Bollinger bandwidth compression, then buys only an expansion
// breakout: a close above the prior 8-hour high on a wide true-range bar
// that closes in the top 30% of its candle. Risk is capped by an ATR stop,
// an ATR trailing stop once in profit, and a 12-bar time stop.
// Bollinger SMA20 +/- 2sd; bandwidth = 4sd/SMA20; compressed when bandwidth <= 35th
// percentile of last 48 bandwidths on at least 3 of last 5 bars. Entry: close > HH8
// (prior 8 highs), true range >= 1.25*ATR14(Wilder), close in top 30% of candle.
// Max 4 positions at 23% equity. Stop entry-1.8*entryATR; trailing arms at
// peak >= entry+2*entryATR, stop peak-2.2*ATR(current); time stop holding>=12 and
// profit <= 0.3%. Cooldown 6 bars. Rank candidates by breakout strength
// (close/HH8-1)/max(ATRpct,0.005), tie ASCII. Min order 50, cash reserve 2%.
import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SLIP = 1000;
interface BarF { o: number; h: number; l: number; c: number; }
interface Pos { entrySeq: number; entryPrice: number; entryAtr: number; peak: number; }
const hist = new Map<string, BarF[]>();
const atr = new Map<string, number | null>();
const bandwidths = new Map<string, number[]>();
const meta = new Map<string, Pos>();
const cooldownUntil = new Map<string, number>();

await runBars({
  onBatch(state, batch) {
    const scale = new Map(state.hello.symbols.map((s) => [s.symbol, 10 ** s.price_scale]));
    for (const bar of batch.bars) {
      const k = scale.get(bar.symbol)!;
      const b: BarF = { o: Number(bar.o) / k, h: Number(bar.h) / k, l: Number(bar.l) / k, c: Number(bar.c) / k };
      let h = hist.get(bar.symbol);
      if (!h) { h = []; hist.set(bar.symbol, h); atr.set(bar.symbol, null); bandwidths.set(bar.symbol, []); }
      const prev = h[h.length - 1];
      h.push(b);
      if (prev) {
        const tr = Math.max(b.h - b.l, Math.abs(b.h - prev.c), Math.abs(b.l - prev.c));
        const cur = atr.get(bar.symbol)!;
        if (cur !== null) atr.set(bar.symbol, (cur * 13 + tr) / 14);
        else if (h.length === 15) {
          let sum = 0;
          for (let i = 1; i <= 14; i++) {
            const p = h[i - 1], x = h[i];
            sum += Math.max(x.h - x.l, Math.abs(x.h - p.c), Math.abs(x.l - p.c));
          }
          atr.set(bar.symbol, sum / 14);
        }
      }
      if (h.length >= 20) {
        const closes = h.slice(-20).map((x) => x.c);
        const sma = closes.reduce((a, x) => a + x, 0) / 20;
        const sd = Math.sqrt(closes.reduce((a, x) => a + (x - sma) ** 2, 0) / 20);
        bandwidths.get(bar.symbol)!.push(sma > 0 ? (4 * sd) / sma : 0);
      }
    }
    if (state.warmingUp) return [];
    const seq = batch.seq;
    const equity = Number(state.equity) / 1e6;
    const sells: SellInput[] = [];
    const sold = new Set<string>();
    const sellAll = (symbol: string) => {
      const held = state.positions.get(symbol);
      if (!held || sold.has(symbol)) return;
      sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP });
      sold.add(symbol);
      meta.delete(symbol);
      cooldownUntil.set(symbol, seq + 6);
    };
    for (const [symbol] of state.positions) {
      const m = meta.get(symbol);
      const h = hist.get(symbol)!;
      const c = h[h.length - 1].c;
      if (!m) { sellAll(symbol); continue; }
      if (c > m.peak) m.peak = c;
      const holding = seq - m.entrySeq;
      const a = atr.get(symbol);
      let exit = false;
      if (c <= m.entryPrice - 1.8 * m.entryAtr) exit = true;
      else if (a && m.peak >= m.entryPrice + 2 * m.entryAtr && c <= m.peak - 2.2 * a) exit = true;
      else if (holding >= 12 && c / m.entryPrice - 1 <= 0.003) exit = true;
      if (exit) sellAll(symbol);
    }
    const buys: BuyInput[] = [];
    let slots = 4 - (state.positions.size - sold.size);
    let cash = Number(state.cash) / 1e6;
    if (slots > 0) {
      const cands: { symbol: string; rank: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol) || sold.has(symbol) || meta.has(symbol)) continue;
        if (seq <= (cooldownUntil.get(symbol) ?? -1)) continue;
        const h = hist.get(symbol)!;
        const a = atr.get(symbol);
        const bw = bandwidths.get(symbol)!;
        if (!a || h.length < 20 || bw.length < 5) continue;
        const window = bw.slice(-48);
        const sorted = [...window].sort((x, y) => x - y);
        const p35 = sorted[Math.min(sorted.length - 1, Math.floor(0.35 * sorted.length))];
        const compressed = bw.slice(-5).filter((x) => x <= p35).length >= 3;
        if (!compressed) continue;
        const cur = h[h.length - 1];
        const prev = h[h.length - 2];
        const hh8 = Math.max(...h.slice(-9, -1).map((x) => x.h));
        if (!(cur.c > hh8)) continue;
        const tr = Math.max(cur.h - cur.l, Math.abs(cur.h - prev.c), Math.abs(cur.l - prev.c));
        if (tr < 1.25 * a) continue;
        if (cur.h > cur.l && (cur.c - cur.l) / (cur.h - cur.l) < 0.7) continue;
        cands.push({ symbol, rank: (cur.c / hh8 - 1) / Math.max(a / cur.c, 0.005) });
      }
      cands.sort((x, y) => y.rank - x.rank || (x.symbol < y.symbol ? -1 : 1));
      for (const cand of cands) {
        if (slots <= 0) break;
        const amt = Math.min(0.23 * equity, cash - 0.02 * equity, Number(state.weightRoom(cand.symbol)) / 1e6);
        if (amt < 50) continue;
        buys.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: BigInt(Math.floor(amt * 1e6)), max_slippage_bps: SLIP });
        cash -= amt;
        const h = hist.get(cand.symbol)!;
        meta.set(cand.symbol, { entrySeq: seq, entryPrice: h[h.length - 1].c, entryAtr: atr.get(cand.symbol) ?? 0, peak: h[h.length - 1].c });
        slots--;
      }
    }
    return [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
