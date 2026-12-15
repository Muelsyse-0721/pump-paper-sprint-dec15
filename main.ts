// Pump Paper Sprint (Dec 15) — a deterministic momentum bot for the pumpfun-replay harness.
//
// Idea, in one paragraph: in the dev window, buying strength was a trap — coins bought
// near their peak with buy volume dominating kept falling (forward returns well under
// 1.0), and very young coins crashed hardest of all. What held up was the opposite:
// coins that had already survived a while, still held a real SOL reserve, and had just
// been sold down (recent sell volume ahead of buy volume, price off its peak but not in
// freefall). Those bounced often enough to matter. So this bot buys survivor dips, not
// breakouts, and manages the exit mechanically: cut losers fast, trail winners, and
// never sit in a coin that has stopped moving. One entry per coin, at most a handful
// open at once, position size scaled by the curve's real reserve (and by the harness's
// 1%-of-reserve order cap). No clock, no randomness, no environment: decisions depend only
// on the event stream, so two executions agree byte for byte.
//
// Guardrails it is built around (competition.yaml): 10 SOL paper capital, at most 5 open
// positions, buys capped at 100 bps of a curve's real reserve per reply, a round trip of
// at least 0.01 SOL on at least 20 distinct coins, max drawdown at most 50%, and prizes
// only for net PnL above holding cash. Fees are roughly 125 bps a side plus a fixed tx
// fee, so a trade needs a move of a few percent just to break even — hence the insistence
// on proven momentum instead of sniping creations, and the refusal to overtrade.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Tunable parameters. Every number here was chosen from the dev window and the fee math,
// then nudged by grade-local runs; the comments say what each one is for.
const P = {
  // Entry filters: a survivor that has just been sold down, not a breakout.
  minAgeSlots: 4_500, // young coins crashed hardest in the dev window; wait for survivors
  maxAgeSlots: 90_000, // still relevant inside a 6h final window
  minReserveSol: 3, // real SOL in the curve: proof strangers put money in
  maxReserveSol: 78, // above this the curve is about to complete and the move is capped
  minCapSol: 0.04, // harness order cap must allow a meaningful buy
  momWindowSlots: 1_200, // lookback for the momentum ratio
  minMomentum: 0.72, // falling, but not in freefall
  maxMomentum: 1.35, // not chasing a vertical move either
  maxFromCreate: 6.0, // price vs creation price ceiling
  flowWindowSlots: 1_800, // buy/sell volume lookback
  minBuyVolSol: 0.2, // somebody is still buying the dip
  maxBuySellRatio: 1.5, // recent flow is not buy-dominated (that was the trap)
  minBuyers: 3, // distinct buyers in the flow window (not one whale)
  minTrades: 25, // total trades seen on the coin
  minPeakDrawdown: 0.0, // dip depth ranks candidates; it is not a hard gate
  maxPeakDrawdown: 0.55, // but not a coin that has already collapsed
  // Sizing.
  baseStakeSol: 0.65, // target stake when the reserve cap allows it (often cap-bound)
  capUseFraction: 0.92, // use at most this share of the per-reply cap
  maxConcurrent: 5, // the harness cap on open positions
  // Guardrail filler: the bar needs round trips on 20 distinct coins, and selective
  // core trades alone may not reach that inside a 6h final window. When the distinct
  // count falls behind pace, buy small, quick filler positions on younger coins just
  // above the 0.01 SOL round-trip minimum, so the insurance costs as little as possible.
  fillerStakeSol: 0.03,
  fillerMinAgeSlots: 600,
  fillerMinReserveSol: 2,
  fillerMinTrades: 8,
  paceSlotsPerCoin: 1_600, // desired distinct coins = elapsed slots / this, capped;
  // a 6h window may hold as few as ~54k slots, so pace must clear 20 coins well before that
  paceTargetCoins: 28,
  paceSlackCoins: 2,
  // Exits (ratios are estimated sell value over cost, fees included in cost).
  stopLoss: 0.86, // cut at roughly -14%
  stagnationSlots: 1_800, // held this long without progress -> leave
  stagnationRatio: 1.0,
  timeStopSlots: 4_500, // held this long without a real gain -> leave
  timeStopRatio: 1.08,
  maxHoldSlots: 12_000, // absolute cap on holding time
  trailArmRatio: 1.18, // trailing stop arms once up this much
  trailGiveback: 0.1, // sell after giving back this share from the peak value
  bigTrailArmRatio: 1.7, // a bigger winner gets a looser trail so it can run
  bigTrailGiveback: 0.16,
  minReserveHoldSol: 2.5, // reserve collapsing under us -> leave
  // Global risk brake.
  brakeEquitySol: 8.6, // below this equity, halve new stakes
  haltEquitySol: 7.2, // below this equity, stop opening new positions
  buySlippageBps: 900,
  sellSlippageBps: 2_500,
};

interface RecentTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  createPrice: number;
  peakPrice: number;
  lastPrice: number;
  trades: number;
  recent: RecentTrade[];
  history: { slot: number; price: number }[];
  entries: number;
  lastEntrySlot: number;
}

interface Held {
  mint: string;
  entrySlot: number;
  peakRatio: number;
  sellPending: boolean;
  filler: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
let firstSlot = -1;
let enteredCount = 0;
let peakEquitySol = 10;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale by 1e9 to keep the ratio in a comfortable float range; only ratios are used.
  return Number(virtualQuote) / Number(virtualToken);
}

function priceAgo(coin: Coin, slot: number): number {
  // Latest recorded price at or before `slot`; 0 when the coin is younger than that.
  let lo = 0;
  let hi = coin.history.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (coin.history[mid].slot <= slot) {
      ans = coin.history[mid].price;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function flowStats(coin: Coin, nowSlot: number): { buyVol: number; sellVol: number; buyers: number } {
  let buyVol = 0;
  let sellVol = 0;
  const buyers = new Set<string>();
  for (const t of coin.recent) {
    if (nowSlot - t.slot > P.flowWindowSlots) continue;
    if (t.isBuy) {
      buyVol += t.sol;
      buyers.add(t.user);
    } else {
      sellVol += t.sol;
    }
  }
  return { buyVol, sellVol, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    if (firstSlot < 0) firstSlot = batch.slot;
    const now = batch.slot;

    // 1. Fold this batch's events into per-coin statistics.
    const touched: Coin[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            createPrice: p,
            peakPrice: p,
            lastPrice: p,
            trades: 0,
            recent: [],
            history: [{ slot: e.slot, price: p }],
            entries: 0,
            lastEntrySlot: -1,
          });
        }
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (coin === undefined) {
          // First seen through a trade (created before the window): age is unknown, so
          // treat creation as now and let the age filter keep us out until it proves out.
          const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coin = {
            mint: e.mint,
            createdSlot: e.slot,
            creator: e.creator,
            createPrice: p,
            peakPrice: p,
            lastPrice: p,
            trades: 0,
            recent: [],
            history: [{ slot: e.slot, price: p }],
            entries: 0,
            lastEntrySlot: -1,
          };
          coins.set(e.mint, coin);
        }
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coin.lastPrice = p;
        if (p > coin.peakPrice) coin.peakPrice = p;
        coin.trades += 1;
        coin.recent.push({ slot: e.slot, isBuy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
        if (coin.recent.length > 400) coin.recent.splice(0, coin.recent.length - 400);
        const lastHist = coin.history[coin.history.length - 1];
        if (lastHist === undefined || e.slot - lastHist.slot >= 40) {
          coin.history.push({ slot: e.slot, price: p });
          if (coin.history.length > 600) coin.history.splice(0, coin.history.length - 600);
        }
        touched.push(coin);
      }
    }

    // 2. Equity estimate for the risk brake: cash plus positions at curve price,
    //    haircut for the sell-side fee.
    let equitySol = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equitySol += (Number(pos.token_amount) * p * 0.985) / SOL;
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;

    // 3. Exits first: freeing a slot matters more than opening a new position.
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (h === undefined) {
        h = { mint, entrySlot: now, peakRatio: 1, sellPending: false, filler: false };
        held.set(mint, h);
      }
      if (h.sellPending) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const valueSol = (Number(pos.token_amount) * p * 0.985) / SOL;
      const costSol = Number(pos.cost_lamports) / SOL;
      const ratio = costSol > 0 ? valueSol / costSol : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = now - h.entrySlot;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      let exit = false;
      if (ratio <= P.stopLoss) exit = true;
      else if (reserveSol < P.minReserveHoldSol) exit = true;
      else if (h.peakRatio >= P.bigTrailArmRatio && ratio <= h.peakRatio * (1 - P.bigTrailGiveback)) exit = true;
      else if (h.peakRatio >= P.trailArmRatio && ratio <= h.peakRatio * (1 - P.trailGiveback)) exit = true;
      else if (age >= P.maxHoldSlots) exit = true;
      else if (h.filler && age >= 2_500 && ratio < 1.05) exit = true; // filler: in and out
      else if (h.filler && age >= 900 && ratio < P.stagnationRatio) exit = true;
      else if (age >= P.timeStopSlots && ratio < P.timeStopRatio) exit = true;
      else if (age >= P.stagnationSlots && ratio < P.stagnationRatio) exit = true;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: P.sellSlippageBps,
        });
        h.sellPending = true;
      }
    }
    // Forget holds the account no longer reports (sold, completed, or flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // 4. Entries: only coins touched by this batch. Core survivor-dip trades first;
    //    small filler trades only when the distinct-coin count is behind pace.
    if (equitySol > P.haltEquitySol) {
      const committed = state.committedPositionCount();
      let room = Math.min(P.maxConcurrent, state.hello.caps.max_open_positions) - committed;
      if (room > 0) {
        const stakeScale = equitySol < P.brakeEquitySol ? 0.5 : 1;
        const elapsed = now - firstSlot;
        const desired = Math.min(P.paceTargetCoins, Math.floor(elapsed / P.paceSlotsPerCoin));
        const fillerWanted = enteredCount < desired - P.paceSlackCoins;
        const candidates: { coin: Coin; score: number; filler: boolean }[] = [];
        const seen = new Set<string>();
        for (const coin of touched) {
          if (seen.has(coin.mint)) continue;
          seen.add(coin.mint);
          if (state.positions.has(coin.mint)) continue;
          // One filler entry per coin; a core coin may be re-entered once, well after
          // the first entry, if the survivor-dip setup forms again.
          if (coin.entries >= 2) continue;
          if (coin.entries === 1 && now - coin.lastEntrySlot < 8_000) continue;
          const age = now - coin.createdSlot;
          if (age > P.maxAgeSlots) continue;
          const curve = state.curves.get(coin.mint);
          if (curve === undefined || curve.complete) continue;
          const reserveSol = Number(curve.real_quote_reserves) / SOL;
          if (reserveSol > P.maxReserveSol) continue;
          const capSol = Number(state.maxBuyLamports(coin.mint)) / SOL;
          if (coin.createPrice > 0 && coin.lastPrice / coin.createPrice > P.maxFromCreate) continue;
          if (coin.peakPrice <= 0) continue;
          const peakDrawdown = 1 - coin.lastPrice / coin.peakPrice;
          if (peakDrawdown > P.maxPeakDrawdown) continue;
          const isCore =
            age >= P.minAgeSlots &&
            coin.trades >= P.minTrades &&
            reserveSol >= P.minReserveSol &&
            capSol >= P.minCapSol &&
            peakDrawdown >= P.minPeakDrawdown;
          if (isCore) {
            const ago = priceAgo(coin, now - P.momWindowSlots);
            if (ago <= 0) continue;
            const momentum = coin.lastPrice / ago;
            if (momentum < P.minMomentum || momentum > P.maxMomentum) continue;
            const flow = flowStats(coin, now);
            if (flow.buyVol < P.minBuyVolSol) continue;
            if (flow.buyVol > P.maxBuySellRatio * Math.max(flow.sellVol, 0.05)) continue;
            if (flow.buyers < P.minBuyers) continue;
            // Rank by dip depth: the deeper the sell-down (within the allowed band),
            // the stronger the bounce setup this strategy is buying.
            candidates.push({ coin, score: peakDrawdown, filler: false });
          } else if (
            fillerWanted &&
            coin.entries === 0 &&
            age >= P.fillerMinAgeSlots &&
            coin.trades >= P.fillerMinTrades &&
            reserveSol >= P.fillerMinReserveSol &&
            capSol >= 0.02
          ) {
            // Filler still avoids the worst of it: some reserve, not collapsed,
            // and ranked by reserve so the exit has liquidity.
            candidates.push({ coin, score: reserveSol / 1000, filler: true });
          }
        }
        // Core before filler, then by score, then mint for determinism.
        candidates.sort(
          (a, b) =>
            Number(a.filler) - Number(b.filler) ||
            b.score - a.score ||
            (a.coin.mint < b.coin.mint ? -1 : 1),
        );
        let freeSol = Number(state.freeCashLamports()) / SOL;
        for (const { coin, filler } of candidates) {
          if (room <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (filler && enteredCount >= desired) continue;
          const capSol = Number(state.maxBuyLamports(coin.mint)) / SOL;
          const target = filler ? P.fillerStakeSol : P.baseStakeSol * stakeScale;
          const stakeSol = Math.min(target, capSol * P.capUseFraction);
          if (stakeSol < 0.02 || freeSol < stakeSol + 0.01) continue;
          orders.push({
            side: 'buy',
            mint: coin.mint,
            quote_lamports: BigInt(Math.floor(stakeSol * SOL)),
            max_slippage_bps: P.buySlippageBps,
          });
          if (coin.entries === 0) enteredCount += 1;
          coin.entries += 1;
          coin.lastEntrySlot = now;
          held.set(coin.mint, { mint: coin.mint, entrySlot: now, peakRatio: 1, sellPending: false, filler });
          freeSol -= stakeSol + 0.01;
          room -= 1;
        }
      }
    }

    return orders;
  },
});
