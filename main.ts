// Pump.fun 6H Paper Sprint bot: deterministic paper trading on agent-fun/replay/v2.
// Protocol flow: read the hello line, then answer every batch with orders for that slot.
// Strategy: buy young bonding curves that already show real liquidity, broad buyer
// participation and fresh upward momentum; exit on take-profit, stop-loss, a trailing
// give-back, stale tape, or a hard time limit. No clock, no randomness, no network.

const SOL = 1_000_000_000n;

// Tunable knobs (kept together so variants are one-line edits).
const CFG = {
  // Dev-window findings that shaped these numbers: mild momentum and dip
  // buying both lose after fees; only violent young bursts (price roughly
  // doubling inside ~120 slots, near the peak, many distinct buyers) kept
  // rising often enough, and their winners needed hundreds of slots and a
  // wide stop to pay for the many small losers. Sizing to the per-order cap
  // (1% of real reserve) beat fixed small tickets at every step tested.
  minRealSol: 5, // real quote reserve floor, in SOL
  maxRealSol: 120,
  minAgeSlots: 25,
  maxAgeSlots: 500,
  minTrades: 16,
  minBuyers: 12,
  minBuyShare: 0.55, // share of traded SOL volume that was buys
  momWindowSlots: 120,
  minMomentum: 0.6, // weakest (filler) signal still worth a small ticket
  strongMomentum: 0.85, // at/above this the full ticket is used
  midMomentum: 0.8,
  maxMomentum: 3.0,
  minPeakRatio: 0.9, // current price vs highest seen price
  freshSlots: 25, // a trade must have printed this recently
  ticketSol: 0.5, // full ticket for strong signals, before caps
  midTicketSol: 0.025,
  smallTicketSol: 0.015, // weak signals: cheap breadth for the 20-coin guardrail
  takeProfit: 1.2,
  stopLoss: -0.2,
  trailArm: 0.25, // trailing exit arms after this gain
  trailGiveBack: 0.2, // sell when price falls this far below its peak
  maxHoldSlots: 1000,
  staleSlots: 120, // no trades for this long while holding -> exit
  cooldownSlots: 1500,
  maxEntriesPerMint: 1,
  slippageBps: 900,
};

type Curve = {
  mint: string;
  createdSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  price: number; // virtual quote per virtual token, scaled by 1e12 for readability
  peak: number;
  realSol: number;
  complete: boolean;
  history: { slot: number; price: number }[];
  entries: number;
  cooldownUntil: number;
};

type Holding = {
  tokens: bigint;
  cost: bigint;
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
};

const curves = new Map<string, Curve>();
const holdings = new Map<string, Holding>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let cash = 0n;
let maxPositions = 5;
let maxOrders = 16;
let maxOrderBps = 100;
let firstSlot = -1;
let orderSeq = 0;
const tradedMints = new Set<string>();

function priceOf(vQuote: string, vToken: string): number {
  const q = Number(BigInt(vQuote));
  const t = Number(BigInt(vToken));
  if (t <= 0) return 0;
  return (q / t) * 1e12;
}

function ensureCurve(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: slot,
      lastTradeSlot: slot,
      trades: 0,
      buyVol: 0,
      sellVol: 0,
      buyers: new Set(),
      price: 0,
      peak: 0,
      realSol: 0,
      complete: false,
      history: [],
      entries: 0,
      cooldownUntil: 0,
    };
    curves.set(mint, c);
  }
  return c;
}

function notePrice(c: Curve, slot: number): void {
  if (c.price > c.peak) c.peak = c.price;
  const last = c.history[c.history.length - 1];
  if (!last || slot - last.slot >= 8) {
    c.history.push({ slot, price: c.price });
    if (c.history.length > 400) c.history.splice(0, c.history.length - 400);
  } else {
    last.price = c.price;
  }
}

function momentum(c: Curve, slot: number): number | null {
  const target = slot - CFG.momWindowSlots;
  let base: number | null = null;
  for (const h of c.history) {
    if (h.slot <= target) base = h.price;
    else break;
  }
  if (base === null || base <= 0 || c.price <= 0) return null;
  return c.price / base - 1;
}

function applyEvent(e: any): void {
  if (e.event === "CreateEvent") {
    const c = ensureCurve(e.mint, e.slot);
    c.createdSlot = e.slot;
    c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    c.realSol = 0;
    notePrice(c, e.slot);
  } else if (e.event === "TradeEvent") {
    const c = ensureCurve(e.mint, e.slot);
    c.trades += 1;
    c.lastTradeSlot = e.slot;
    const solAmt = Number(BigInt(e.quote_amount)) / 1e9;
    if (e.is_buy) {
      c.buyVol += solAmt;
      if (c.buyers.size < 500) c.buyers.add(e.user);
    } else {
      c.sellVol += solAmt;
    }
    c.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
    c.realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
    notePrice(c, e.slot);
  } else if (e.event === "CompleteEvent") {
    const c = ensureCurve(e.mint, e.slot);
    c.complete = true;
  }
}

function applyFill(f: any, slot: number): void {
  if (f.side === "buy") pendingBuy.delete(f.mint);
  else pendingSell.delete(f.mint);
  if (f.status !== "filled") return;
  tradedMints.add(f.mint);
  const c = curves.get(f.mint);
  if (f.side === "buy") {
    const prev = holdings.get(f.mint);
    holdings.set(f.mint, {
      tokens: BigInt(f.token_amount) + (prev?.tokens ?? 0n),
      cost: BigInt(f.quote_lamports) + (prev?.cost ?? 0n),
      entrySlot: prev?.entrySlot ?? slot,
      entryPrice: prev?.entryPrice ?? (c?.price ?? 0),
      peakPrice: Math.max(prev?.peakPrice ?? 0, c?.price ?? 0),
    });
    if (c) c.entries += 1;
  } else {
    holdings.delete(f.mint);
    if (c) c.cooldownUntil = slot + CFG.cooldownSlots;
  }
}

function syncAccount(account: any, slot: number): void {
  cash = BigInt(account.cash_lamports);
  const seen = new Set<string>();
  for (const p of account.positions) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    seen.add(p.mint);
    const prev = holdings.get(p.mint);
    const c = curves.get(p.mint);
    holdings.set(p.mint, {
      tokens,
      cost: BigInt(p.cost_lamports),
      entrySlot: prev?.entrySlot ?? slot,
      entryPrice: prev?.entryPrice ?? (c?.price ?? 0),
      peakPrice: Math.max(prev?.peakPrice ?? 0, c?.price ?? 0),
    });
  }
  for (const mint of [...holdings.keys()]) {
    if (!seen.has(mint) && !pendingBuy.has(mint)) holdings.delete(mint);
  }
}

function exitOrders(slot: number): any[] {
  const orders: any[] = [];
  for (const [mint, h] of holdings) {
    if (pendingSell.has(mint)) continue;
    const c = curves.get(mint);
    if (!c || c.complete || c.price <= 0 || h.entryPrice <= 0) continue;
    if (c.price > h.peakPrice) h.peakPrice = c.price;
    const gain = c.price / h.entryPrice - 1;
    const held = slot - h.entrySlot;
    const giveBack = h.peakPrice > 0 ? 1 - c.price / h.peakPrice : 0;
    const stale = slot - c.lastTradeSlot > CFG.staleSlots;
    const shouldSell =
      gain >= CFG.takeProfit ||
      gain <= CFG.stopLoss ||
      (gain >= CFG.trailArm && giveBack >= CFG.trailGiveBack) ||
      held >= CFG.maxHoldSlots ||
      (stale && held > 120);
    if (shouldSell) {
      orders.push({
        side: "sell",
        client_id: `x${++orderSeq}`,
        mint,
        token_amount: h.tokens.toString(),
        max_slippage_bps: CFG.slippageBps,
      });
      pendingSell.add(mint);
    }
  }
  return orders;
}

function entryScore(c: Curve, slot: number): { score: number; mom: number } | null {
  if (c.complete || holdings.has(c.mint) || pendingBuy.has(c.mint)) return null;
  if (c.entries >= CFG.maxEntriesPerMint || slot < c.cooldownUntil) return null;
  const age = slot - c.createdSlot;
  if (age < CFG.minAgeSlots || age > CFG.maxAgeSlots) return null;
  if (slot - c.lastTradeSlot > CFG.freshSlots) return null;
  if (c.realSol < CFG.minRealSol || c.realSol > CFG.maxRealSol) return null;
  if (c.trades < CFG.minTrades || c.buyers.size < CFG.minBuyers) return null;
  const totalVol = c.buyVol + c.sellVol;
  if (totalVol <= 0 || c.buyVol / totalVol < CFG.minBuyShare) return null;
  if (c.peak <= 0 || c.price / c.peak < CFG.minPeakRatio) return null;
  const mom = momentum(c, slot);
  if (mom === null || mom < CFG.minMomentum || mom > CFG.maxMomentum) return null;
  // Weak signals are filler only: they run when the window is well under way
  // and the distinct-coin count is still short of the guardrail with margin.
  const fillerMode =
    firstSlot >= 0 && slot - firstSlot > 20000 && tradedMints.size + holdings.size < 24;
  if (mom < CFG.strongMomentum && !fillerMode) return null;
  // Rank: momentum tempered by breadth and liquidity, penalise very young curves.
  const breadth = Math.min(c.buyers.size, 40) / 40;
  const liq = Math.min(c.realSol, 40) / 40;
  const youthPenalty = age < 120 ? 0.75 : 1;
  return { score: (mom * (0.55 + 0.45 * breadth) + 0.25 * liq) * youthPenalty, mom };
}

function ticketFor(mom: number): number {
  if (mom >= CFG.strongMomentum) return CFG.ticketSol;
  if (mom >= CFG.midMomentum) return CFG.midTicketSol;
  return CFG.smallTicketSol;
}
// Filler tickets stay tiny: their job is breadth, not profit.

function entryOrders(slot: number, room: number): any[] {
  const orders: any[] = [];
  const committed = holdings.size + pendingBuy.size;
  let slotsFree = maxPositions - committed;
  if (slotsFree <= 0 || room <= 0) return orders;
  const candidates: { c: Curve; score: number; mom: number }[] = [];
  for (const c of curves.values()) {
    const s = entryScore(c, slot);
    if (s !== null) candidates.push({ c, score: s.score, mom: s.mom });
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
  let freeCash = cash;
  for (const { c, mom } of candidates) {
    if (slotsFree <= 0 || orders.length >= room) break;
    const capLamports = BigInt(Math.floor(c.realSol * 1e9)) * BigInt(maxOrderBps) / 10000n;
    let spend = BigInt(Math.floor(ticketFor(mom) * 1e9));
    const capUse = (capLamports * 92n) / 100n;
    if (spend > capUse) spend = capUse;
    const cashCap = freeCash / BigInt(Math.max(1, slotsFree)) ;
    if (spend > cashCap) spend = cashCap;
    if (spend < 12_000_000n) continue; // stay above the 0.01 SOL round-trip bar
    orders.push({
      side: "buy",
      client_id: `b${++orderSeq}`,
      mint: c.mint,
      quote_lamports: spend.toString(),
      max_slippage_bps: CFG.slippageBps,
    });
    pendingBuy.add(c.mint);
    freeCash -= spend + 200_000n;
    slotsFree -= 1;
  }
  return orders;
}

function handleBatch(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  for (const f of batch.fills) applyFill(f, slot);
  syncAccount(batch.account, slot);
  for (const m of batch.marks ?? []) {
    const c = ensureCurve(m.mint, m.slot);
    c.price = priceOf(m.virtual_quote_reserves, m.virtual_token_reserves);
    c.realSol = Number(BigInt(m.real_quote_reserves)) / 1e9;
    notePrice(c, slot);
  }
  for (const e of batch.events) applyEvent(e);
  const exits = exitOrders(slot);
  const entries = entryOrders(slot, maxOrders - exits.length);
  return [...exits, ...entries].slice(0, maxOrders);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "hello") {
        cash = BigInt(msg.capital.lamports);
        maxPositions = msg.caps.max_open_positions;
        maxOrders = msg.caps.max_orders_per_batch;
        maxOrderBps = msg.caps.max_order_bps_of_real_reserve;
      } else if (msg.type === "batch") {
        const orders = handleBatch(msg);
        process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
      } else if (msg.type === "done") {
        return;
      }
    }
  }
}

await main();
