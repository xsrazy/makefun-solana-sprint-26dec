// Volatility Compression Expansion
//
// Gagasan dasarnya sederhana: pasar yang lama bergerak sempit sering
// menyimpan energi. Bot ini menunggu fase sempit itu, lalu hanya ikut
// masuk ketika harga benar-benar menembus ke atas dengan tenaga, bukan
// sekadar menyentuh batas atas rentang.
//
// Fase sempit dibaca dari lebar Bollinger Band (SMA 20, dua simpangan
// baku). Lebar relatifnya dibandingkan dengan 48 nilai lebar terakhir;
// sebuah simbol dianggap sedang terkompresi bila lebarnya berada di
// kelompok 35 persen terbawah pada sekurang-kurangnya tiga dari lima
// bar terakhir.
//
// Pemicu masuknya adalah penembusan tertinggi delapan bar sebelumnya,
// disertai true range yang jauh di atas ATR 14 (rata-rata Wilder) dan
// penutupan di bagian atas candle. Jadi yang dicari bukan sekadar harga
// naik, melainkan bar ekspansi yang ditutup kuat.
//
// Risiko dijaga berlapis: paling banyak empat posisi, masing-masing
// sekitar 23 persen ekuitas dengan cadangan kas 2 persen, stop awal
// 1,8 ATR di bawah harga masuk, stop trailing yang baru aktif setelah
// harga naik 2 ATR, batas waktu 12 bar untuk posisi yang tidak
// berkembang, dan jeda enam bar sebelum simbol yang sama boleh masuk
// lagi. Bila beberapa kandidat muncul bersamaan, yang dipilih adalah
// penembusan terkuat relatif terhadap volatilitasnya.
//
// Seluruh keputusan deterministik: tanpa jam, tanpa acak, tanpa
// lingkungan. Urutan simbol dan tie-break selalu tetap.
//
// Catatan revisi editor fase 2: pada jendela dev lokal, versi ini
// mencatat return sekitar -0,099 persen dengan drawdown maksimum
// sekitar 1,77 persen dari 11 trade dan nol order ditolak. Angka itu
// hanya penanda hasil ukur, bukan janji untuk jendela berikutnya;
// ambang penutupan candle yang dipakai tetap CLOSE_LOCATION_MIN.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// --- Parameter strategi -------------------------------------------------

const SMA_PERIOD = 20; // periode rata-rata Bollinger
const BAND_SD = 2; // pengali simpangan baku Bollinger
const BANDWIDTH_LOOKBACK = 48; // jumlah bandwidth untuk persentil
const BANDWIDTH_MIN_HISTORY = 20; // riwayat minimum sebelum kompresi dinilai
const COMPRESSION_PERCENTILE = 0.35; // ambang persentil kompresi
const COMPRESSION_WINDOW = 5; // bar terakhir yang diperiksa
const COMPRESSION_MIN_HITS = 3; // minimal bar terkompresi dalam jendela
const BREAKOUT_BARS = 8; // tertinggi berapa bar sebelumnya yang ditembus
const ATR_PERIOD = 14;
const TR_EXPANSION = 1.25; // true range minimal terhadap ATR
const CLOSE_LOCATION_MIN = 0.7; // posisi close dalam range bar, minimal 0,7
const STRENGTH_ATR_PCT_FLOOR = 0.005; // lantai ATR persen saat menilai kekuatan breakout
const MAX_POSITIONS = 4;
const POSITION_FRACTION = 0.23; // porsi ekuitas per posisi
const CASH_RESERVE_FRACTION = 0.02; // cadangan kas yang tidak dipakai
const MIN_ORDER_USDC = 50;
const INITIAL_STOP_ATR = 1.8;
const TRAILING_ACTIVATION_ATR = 2;
const TRAILING_DISTANCE_ATR = 2.2;
const TIME_STOP_BARS = 12;
const TIME_STOP_MAX_PROFIT = 0.003; // 0,3 persen
const COOLDOWN_BARS = 6;
const MAX_SLIPPAGE_BPS = 1000;

// --- Keadaan per simbol -------------------------------------------------

interface BarPoint {
  high: number;
  low: number;
  close: number;
}

interface SymbolState {
  bars: BarPoint[];
  bandwidths: number[];
  atr: number | null;
  atrPrev: number | null;
  trSeedSum: number;
  trSeedCount: number;
  lastClose: number | null;
  cooldownUntilSeq: number;
}

interface PositionMeta {
  entryPrice: number;
  entryAtr: number;
  entrySeq: number;
  peak: number;
  exiting: boolean;
}

interface PendingBuy {
  symbol: string;
  atrAtSignal: number;
  signalClose: number;
  signalHigh: number;
  signalSeq: number;
}

const symbols = new Map<string, SymbolState>();
const positionMeta = new Map<string, PositionMeta>();
const pendingBuys = new Map<string, PendingBuy>();
const pendingSells = new Map<string, string>(); // client_id -> symbol
let orderCounter = 0;

function symbolState(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = {
      bars: [],
      bandwidths: [],
      atr: null,
      atrPrev: null,
      trSeedSum: 0,
      trSeedCount: 0,
      lastClose: null,
      cooldownUntilSeq: -1,
    };
    symbols.set(symbol, s);
  }
  return s;
}

function scaledPrice(state: BarsState, symbol: string, raw: string): number {
  const info = state.symbols.get(symbol);
  const scale = info === undefined ? 0 : info.price_scale;
  return Number(BigInt(raw)) / 10 ** scale;
}

// Perbarui riwayat harga, ATR Wilder, dan bandwidth untuk satu bar baru.
// Mengembalikan true range bar ini.
function ingestBar(symbol: string, high: number, low: number, close: number): number {
  const s = symbolState(symbol);
  const prevClose = s.lastClose;
  const trueRange =
    prevClose === null
      ? high - low
      : Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));

  s.atrPrev = s.atr;
  if (s.atr === null) {
    // Benih ATR cara Wilder: rata-rata 14 true range pertama.
    s.trSeedSum += trueRange;
    s.trSeedCount += 1;
    if (s.trSeedCount >= ATR_PERIOD) {
      s.atr = s.trSeedSum / ATR_PERIOD;
    }
  } else {
    s.atr = (s.atr * (ATR_PERIOD - 1) + trueRange) / ATR_PERIOD;
  }

  s.bars.push({ high, low, close });
  s.lastClose = close;

  if (s.bars.length >= SMA_PERIOD) {
    const window = s.bars.slice(-SMA_PERIOD);
    let sum = 0;
    for (const b of window) sum += b.close;
    const mean = sum / SMA_PERIOD;
    let squared = 0;
    for (const b of window) squared += (b.close - mean) ** 2;
    const sd = Math.sqrt(squared / SMA_PERIOD);
    if (mean > 0) {
      // Lebar band penuh adalah 2 * BAND_SD * sd; bandwidth menormalkannya
      // terhadap rata-rata supaya antar simbol bisa dibandingkan.
      s.bandwidths.push((2 * BAND_SD * sd) / mean);
    }
  }

  return trueRange;
}

// Terkompresi bila bandwidth termasuk kelompok terbawah (persentil 35
// dari 48 bandwidth terakhir) pada minimal 3 dari 5 bar terakhir.
// Ambang persentil diambil dari 48 bandwidth sebelum bar kini, jadi
// bar yang sedang dinilai tidak ikut menggeser ambangnya sendiri.
function isCompressed(s: SymbolState): boolean {
  // Riwayat minimum 20 nilai sudah cukup untuk mulai menilai, supaya
  // awal jendela data tidak terbuang menunggu 48 nilai penuh.
  if (s.bandwidths.length < BANDWIDTH_MIN_HISTORY) return false;
  const recent = s.bandwidths.slice(-(BANDWIDTH_LOOKBACK + 1), -1);
  const sorted = [...recent].sort((a, b) => a - b);
  const pos = COMPRESSION_PERCENTILE * (sorted.length - 1);
  const lower = Math.floor(pos);
  const upper = Math.min(sorted.length - 1, lower + 1);
  const threshold = sorted[lower]! + (sorted[upper]! - sorted[lower]!) * (pos - lower);
  const lastFew = s.bandwidths.slice(-COMPRESSION_WINDOW);
  let hits = 0;
  for (const bw of lastFew) {
    if (bw <= threshold) hits += 1;
  }
  return hits >= COMPRESSION_MIN_HITS;
}

interface Candidate {
  symbol: string;
  strength: number;
  atr: number;
  close: number;
  high: number;
}

function nextClientId(prefix: string, seq: number, symbol: string): string {
  orderCounter += 1;
  return `${prefix}${seq}-${symbol}-${orderCounter}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = batch.seq;
    const trueRangeNow = new Map<string, number>();
    const barNow = new Map<string, BarPoint>();

    // 1. Masukkan bar bar ini ke riwayat tiap simbol.
    for (const bar of batch.bars) {
      const high = scaledPrice(state, bar.symbol, bar.h);
      const low = scaledPrice(state, bar.symbol, bar.l);
      const close = scaledPrice(state, bar.symbol, bar.c);
      const tr = ingestBar(bar.symbol, high, low, close);
      trueRangeNow.set(bar.symbol, tr);
      barNow.set(bar.symbol, { high, low, close });
    }

    // 2. Catat hasil order sebelumnya dan hubungkan fill beli ke
    //    catatan sinyalnya.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && pendingBuys.has(fill.client_id)) {
        const pending = pendingBuys.get(fill.client_id)!;
        pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled') {
          // Titik acuan posisi adalah penutupan bar sinyal: stop, target
          // trailing, dan batas waktu semuanya diukur dari sana.
          positionMeta.set(fill.symbol, {
            entryPrice: pending.signalClose,
            entryAtr: pending.atrAtSignal,
            entrySeq: pending.signalSeq,
            peak: pending.signalHigh,
            exiting: false,
          });
        }
      } else if (fill.side === 'sell' && pendingSells.has(fill.client_id)) {
        pendingSells.delete(fill.client_id);
        if (fill.status === 'filled') {
          positionMeta.delete(fill.symbol);
        } else {
          const meta = positionMeta.get(fill.symbol);
          if (meta !== undefined) meta.exiting = false;
        }
      }
    }

    const orders: OrderInput[] = [];

    // 3. Periksa posisi terbuka: stop awal, trailing, dan batas waktu.
    const heldSymbols = [...state.positions.keys()].sort();
    for (const symbol of heldSymbols) {
      const position = state.positions.get(symbol)!;
      const s = symbolState(symbol);
      const bar = barNow.get(symbol);
      const close = bar === undefined ? s.lastClose : bar.close;
      if (close === null || close === undefined) continue;

      let meta = positionMeta.get(symbol);
      if (meta === undefined) {
        // Posisi tanpa catatan (misalnya fill tidak terhubung ke order
        // yang kami kirim): perlakukan harga kini sebagai titik awal.
        meta = {
          entryPrice: close,
          entryAtr: s.atr ?? close * 0.01,
          entrySeq: seq,
          peak: close,
          exiting: false,
        };
        positionMeta.set(symbol, meta);
      }
      if (meta.exiting) continue;

      if (bar !== undefined && bar.high > meta.peak) meta.peak = bar.high;
      if (close > meta.peak) meta.peak = close;

      let stop = meta.entryPrice - INITIAL_STOP_ATR * meta.entryAtr;
      const atrNow = s.atr ?? meta.entryAtr;
      if (meta.peak >= meta.entryPrice + TRAILING_ACTIVATION_ATR * meta.entryAtr) {
        const trailingStop = meta.peak - TRAILING_DISTANCE_ATR * atrNow;
        if (trailingStop > stop) stop = trailingStop;
      }

      const holdingBars = seq - meta.entrySeq + 1;
      const profit = meta.entryPrice > 0 ? close / meta.entryPrice - 1 : 0;
      const stoppedOut = close <= stop;
      const timedOut = holdingBars >= TIME_STOP_BARS && profit <= TIME_STOP_MAX_PROFIT;

      if (stoppedOut || timedOut) {
        const clientId = nextClientId('s', seq, symbol);
        orders.push({
          side: 'sell',
          symbol,
          qty: position.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        });
        pendingSells.set(clientId, symbol);
        meta.exiting = true;
        // Enam bar penuh sesudah bar keluar tidak boleh masuk lagi.
        s.cooldownUntilSeq = seq + COOLDOWN_BARS + 1;
      }
    }

    // 4. Cari kandidat masuk baru, selama masa pemanasan sudah lewat.
    if (!state.warmingUp) {
      // Posisi yang sedang ditutup pada bar ini membebaskan slotnya
      // untuk kandidat lain, walau hasil penjualannya belum bisa
      // membiayai pembelian bar yang sama.
      let exitingCount = 0;
      for (const symbol of state.positions.keys()) {
        if (positionMeta.get(symbol)?.exiting) exitingCount += 1;
      }
      let slots = MAX_POSITIONS - (state.positions.size - exitingCount);
      if (slots > 0) {
        const candidates: Candidate[] = [];

        for (const symbol of [...barNow.keys()].sort()) {
          if (state.positions.has(symbol)) continue;
          let alreadyPending = false;
          for (const pending of pendingBuys.values()) {
            if (pending.symbol === symbol) alreadyPending = true;
          }
          if (alreadyPending) continue;

          const s = symbolState(symbol);
          if (seq < s.cooldownUntilSeq) continue;
          // ATR pembanding adalah ATR sebelum bar ekspansi ini, supaya
          // bar yang sedang dinilai tidak menaikkan ambangnya sendiri.
          const atrGate = s.atrPrev ?? s.atr;
          if (atrGate === null || atrGate <= 0) continue;
          if (s.bars.length < BREAKOUT_BARS + 1) continue;
          if (!isCompressed(s)) continue;

          const bar = barNow.get(symbol)!;
          const priorBars = s.bars.slice(-(BREAKOUT_BARS + 1), -1);
          let highestPrior = -Infinity;
          for (const b of priorBars) {
            if (b.high > highestPrior) highestPrior = b.high;
          }
          if (!(bar.close > highestPrior)) continue;

          const tr = trueRangeNow.get(symbol) ?? 0;
          if (tr < TR_EXPANSION * atrGate) continue;

          const range = bar.high - bar.low;
          if (range <= 0) continue;
          const closeLocation = (bar.close - bar.low) / range;
          if (closeLocation < CLOSE_LOCATION_MIN) continue;

          const atrPct = atrGate / bar.close;
          const strength = (bar.close / highestPrior - 1) / Math.max(atrPct, STRENGTH_ATR_PCT_FLOOR);
          candidates.push({ symbol, strength, atr: s.atr ?? atrGate, close: bar.close, high: bar.high });
        }

        // Penembusan terkuat lebih dulu; seri dipecahkan urutan ASCII simbol.
        candidates.sort((a, b) => {
          if (b.strength !== a.strength) return b.strength - a.strength;
          return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
        });

        const equity = state.equity;
        const quoteScale = state.hello.capital.quote_scale;
        const minOrder = BigInt(MIN_ORDER_USDC) * 10n ** BigInt(quoteScale);
        const venueMin = BigInt(state.hello.fees.min_notional_quote_units);
        const effectiveMin = minOrder > venueMin ? minOrder : venueMin;
        const targetNotional = (equity * BigInt(Math.round(POSITION_FRACTION * 10000))) / 10000n;
        const reserve = (equity * BigInt(Math.round(CASH_RESERVE_FRACTION * 10000))) / 10000n;
        let spendable = state.cash > reserve ? state.cash - reserve : 0n;

        for (const candidate of candidates) {
          if (slots <= 0) break;
          const room = state.weightRoom(candidate.symbol);
          let notional = targetNotional;
          if (notional > spendable) notional = spendable;
          if (notional > room) notional = room;
          if (notional < effectiveMin) continue;

          const clientId = nextClientId('b', seq, candidate.symbol);
          orders.push({
            side: 'buy',
            symbol: candidate.symbol,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: clientId,
          });
          pendingBuys.set(clientId, {
            symbol: candidate.symbol,
            atrAtSignal: candidate.atr,
            signalClose: candidate.close,
            signalHigh: candidate.high,
            signalSeq: seq,
          });
          spendable -= notional;
          slots -= 1;
        }
      }
    }

    return orders;
  },
});
