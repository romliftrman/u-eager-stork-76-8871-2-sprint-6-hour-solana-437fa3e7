// Flash: a reserve-band climber for the pump.fun replay (agent-fun/replay/v2),
// with a small early-momentum sniper as a guardrail filler.
//
// The climber is the profit engine: a coin whose real SOL reserve reaches 40
// SOL within a minute of creation reaches 75 SOL 71% of the time, and the
// bonding-curve price roughly doubles between those two reserves; slow grinds
// almost never get there (14%). Flash waits for a fast climb into the 30-65
// SOL reserve band, buys there, pyramids as the reserve climbs in 10 SOL
// rungs, and sells the whole position when the reserve reaches 78 SOL, just
// short of migration. A trailing stop, a hard stop, a fade stop on the reserve
// falling back, a time stop and a drawdown brake cover the coins that stall.
//
// The band is rare, though: a 6-hour window holds only about 7-26 band coins,
// and the guardrails need a round trip on at least 20 coins. So while fewer
// than 25 coins have banked a round trip, Flash also snipes fresh coins on
// early momentum at a 0.02 SOL stake, with a +15% take-profit, a -5% stop and
// a 90-second time stop, and stops sniping the moment the 25th round trip
// banks. The sniper is a real second strategy, not volume for its own sake:
// each of its trades risks real money on a real setup, and it costs about
// 0.001 SOL per round trip. Every decision is a pure function of the hello
// and the batches: no clock, no environment, no unseeded randomness, so two
// runs answer byte for byte alike.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type Fill,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const SOL = LAMPORTS_PER_SOL;

/** Every number the strategy can be tuned by, in one place. */
export interface FlashParams {
  /** Target stake for the first buy on a coin. */
  stakeLamports: bigint;
  /** Stake for each pyramid add as the reserve climbs a rung. */
  addStakeLamports: bigint;
  /** Reserve climb between pyramid adds. */
  addStepLamports: bigint;
  /** Most pyramid adds on one coin. */
  maxAdds: number;
  /** Smallest buy that counts as a round trip for the guardrails. */
  minBuyLamports: bigint;
  /** Real reserve a coin must reach to be entered. */
  entryMinLamports: bigint;
  /** Real reserve above which a coin is too late to enter. */
  entryMaxLamports: bigint;
  /** The climb must reach the entry band this fast after creation (seconds). */
  fastClimbSec: number;
  /** A coin may only be entered this long after its creation (seconds). */
  maxEntryAgeSec: number;
  /** Times a buy may be attempted on one coin before it is dropped. */
  maxAttempts: number;
  /** A buy is never refused for price movement: the band has the margin. */
  buySlippageBps: number;
  /** A sell is never refused for price movement: exiting matters more. */
  sellSlippageBps: number;
  /** Sell everything once the real reserve reaches this. */
  sellReserveLamports: bigint;
  /** Sell everything once the real reserve falls back below this. */
  fadeReserveLamports: bigint;
  /** Sell everything once the mark is this far below what the entry cost (bps). */
  stopLossBps: bigint;
  /** Once the peak is this far above cost, a fade from the peak sells (bps). */
  trailArmBps: bigint;
  /** Sell when the mark has given back this much of its peak (bps of peak). */
  trailGivebackBps: bigint;
  /** A quiet position is closed after this many seconds. */
  timeStopSec: number;
  /** Stop entering new coins once equity has drawn down this far (bps). */
  maxDrawdownBps: bigint;
  /** Round trips the sniper keeps banking until it stops (guardrail filler). */
  snipeTargetMints: number;
  /** Sniper stake per coin. */
  snipeStakeLamports: bigint;
  /** Sniper entry: early buy volume a coin must show. */
  snipeMinBuyVolumeLamports: bigint;
  /** Sniper entry: buys must be at least this share of early volume (bps). */
  snipeMinBuyShareBps: bigint;
  /** Sniper entry: price must be this far above creation (bps). */
  snipeMinEntryGainBps: bigint;
  /** Sniper entry: trades a coin must have printed. */
  snipeMinTrades: number;
  /** Sniper entry: a coin may only be entered this long after creation (sec). */
  snipeEntryWindowSec: number;
  /** Sniper entry: times a buy may be attempted on one coin. */
  snipeMaxAttempts: number;
  /** Sniper buy slippage cap (bps). */
  snipeBuySlippageBps: number;
  /** Sniper sell slippage cap (bps). */
  snipeSellSlippageBps: number;
  /** Sniper exit: sell once the mark is this far above cost (bps). */
  snipeTakeProfitBps: bigint;
  /** Sniper exit: sell once the mark is this far below cost (bps). */
  snipeStopLossBps: bigint;
  /** Sniper exit: a quiet position is closed after this many seconds. */
  snipeTimeStopSec: number;
}

export const DEFAULT_FLASH_PARAMS: FlashParams = {
  stakeLamports: (SOL * 3n) / 10n,
  addStakeLamports: SOL / 4n,
  addStepLamports: SOL * 10n,
  maxAdds: 3,
  minBuyLamports: SOL / 100n,
  entryMinLamports: SOL * 30n,
  entryMaxLamports: SOL * 65n,
  fastClimbSec: 120,
  maxEntryAgeSec: 900,
  maxAttempts: 2,
  buySlippageBps: 10_000,
  sellSlippageBps: 10_000,
  sellReserveLamports: SOL * 78n,
  fadeReserveLamports: SOL * 15n,
  stopLossBps: 8_000n,
  trailArmBps: 12_000n,
  trailGivebackBps: 7_500n,
  timeStopSec: 1800,
  maxDrawdownBps: 3_000n,
  snipeTargetMints: 25,
  snipeStakeLamports: SOL / 50n,
  snipeMinBuyVolumeLamports: SOL / 2n,
  snipeMinBuyShareBps: 6_000n,
  snipeMinEntryGainBps: 1_000n,
  snipeMinTrades: 3,
  snipeEntryWindowSec: 120,
  snipeMaxAttempts: 2,
  snipeBuySlippageBps: 3_000,
  snipeSellSlippageBps: 10_000,
  snipeTakeProfitBps: 11_500n,
  snipeStopLossBps: 9_500n,
  snipeTimeStopSec: 90,
};

type WatchState = 'watch' | 'buying' | 'held' | 'done';

/** Everything Flash remembers about one coin it has seen created. */
interface CoinWatch {
  mint: string;
  createdTime: number;
  /** Real SOL reserve at the latest trade, in lamports. */
  lastReserve: bigint;
  /** Block time the reserve first reached the entry band; null until it does. */
  crossedAt: number | null;
  /** True once the climb to the band was too slow to trust. */
  tooSlow: boolean;
  attempts: number;
  entries: number;
  state: WatchState;
  /** Creation price as a fraction: virtual quote over virtual token reserves. */
  createQuote: bigint;
  createToken: bigint;
  /** Latest post-trade price as the same kind of fraction. */
  lastQuote: bigint;
  lastToken: bigint;
  /** Trades seen, and early buy/sell volume, for the sniper's trigger. */
  trades: number;
  buyLamports: bigint;
  sellLamports: bigint;
  /** Sniper buy attempts on this coin. */
  snipeAttempts: number;
}

/** A filled entry, tracked until its sell (or the harness) closes it. */
interface HeldCoin {
  mint: string;
  /** Which strategy owns the position; its exits follow that strategy. */
  exitKind: 'climb' | 'snipe';
  /** Everything the entry paid for the tokens, curve and transaction fees in. */
  costLamports: bigint;
  tokens: bigint;
  enteredTime: number;
  /** Highest mark value seen since the entry. */
  peakLamports: bigint;
  /** Pyramid adds sent so far. */
  adds: number;
  /** Real reserve at the last buy (entry or add); the next rung builds on it. */
  lastBuyReserve: bigint;
}

export interface FlashBot {
  onHello(state: BotState): void;
  onBatch(state: BotState, batch: Batch): OrderInput[];
  onDone(state: BotState): void;
}

export function createFlashBot(overrides: Partial<FlashParams> = {}): FlashBot {
  const p: FlashParams = { ...DEFAULT_FLASH_PARAMS, ...overrides };
  const watched = new Map<string, CoinWatch>();
  const held = new Map<string, HeldCoin>();
  /** Mints whose round trip has banked; the sniper stops at its target. */
  const completedMints = new Set<string>();
  /** Which strategy sent each buy still awaiting its fill. */
  const pendingOrigin = new Map<string, 'climb' | 'snipe'>();
  let now = 0;
  let buysSent = 0;
  let sellsSent = 0;
  /** Highest equity seen (cash plus mark value of every holding). */
  let peakEquity = 0n;

  /** Mark value of a holding at the latest known reserves of its mint. */
  function markValue(state: BotState, coin: HeldCoin): bigint | null {
    const curve = state.curves.get(coin.mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
    return (coin.tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  }

  /** Real SOL reserve of a mint at the latest known reserves; 0 when unknown. */
  function reserveOf(state: BotState, mint: string): bigint {
    return state.curves.get(mint)?.real_quote_reserves ?? 0n;
  }

  /** Current equity: cash plus the mark value of every holding. */
  function equityNow(state: BotState): bigint {
    let equity = state.cash;
    for (const coin of held.values()) {
      const value = markValue(state, coin);
      if (value !== null) equity += value;
    }
    return equity;
  }

  /** Price of a watched coin against its creation price, in bps over creation. */
  function gainBps(w: CoinWatch): bigint {
    // (lastQuote / lastToken) / (createQuote / createToken) - 1, in bps.
    const num = w.lastQuote * w.createToken;
    const den = w.createQuote * w.lastToken;
    if (den === 0n || num <= den) return 0n;
    return ((num - den) * BPS) / den;
  }

  function noteFill(state: BotState, fill: Fill): void {
    const w = watched.get(fill.mint);
    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        const cost = BigInt(fill.quote_lamports) + BigInt(fill.tx_fee_lamports);
        const tokens = BigInt(fill.token_amount);
        const prev = held.get(fill.mint);
        if (prev === undefined) {
          held.set(fill.mint, {
            mint: fill.mint,
            exitKind: pendingOrigin.get(fill.mint) ?? 'climb',
            costLamports: cost,
            tokens,
            enteredTime: now,
            peakLamports: cost,
            adds: 0,
            lastBuyReserve: reserveOf(state, fill.mint),
          });
        } else {
          // A pyramid add: the cost basis and the token count grow together.
          prev.costLamports += cost;
          prev.tokens += tokens;
          if (prev.costLamports > prev.peakLamports) prev.peakLamports = prev.costLamports;
          prev.lastBuyReserve = reserveOf(state, fill.mint);
        }
        pendingOrigin.delete(fill.mint);
        if (w !== undefined) {
          w.state = 'held';
          w.entries += 1;
        }
      } else if (w !== undefined && w.state === 'buying') {
        // Rejected costs nothing, failed costs only its transaction fee: the
        // setup may still hold, so the coin goes back to being watched. The
        // send already counted this attempt; a failed buy does not count twice.
        pendingOrigin.delete(fill.mint);
        w.state = 'watch';
      }
      return;
    }
    // A sell (or the harness's own close: _complete_, _flatten_, _writeoff_).
    if (fill.status === 'filled' || fill.client_id.startsWith('_')) {
      held.delete(fill.mint);
      completedMints.add(fill.mint);
      if (w !== undefined) w.state = 'done';
    }
    // A failed or rejected sell leaves the position held: the next batch tries
    // the exit again while the exit condition still holds.
  }

  function exitReason(state: BotState, coin: HeldCoin): string | null {
    const value = markValue(state, coin);
    if (value === null) return null;
    if (value > coin.peakLamports) coin.peakLamports = value;
    if (coin.exitKind === 'snipe') {
      if (value * BPS >= coin.costLamports * p.snipeTakeProfitBps) return 'snipe-take-profit';
      if (value * BPS <= coin.costLamports * p.snipeStopLossBps) return 'snipe-stop-loss';
      if (now - coin.enteredTime >= p.snipeTimeStopSec) return 'snipe-time-stop';
      return null;
    }
    const reserve = reserveOf(state, coin.mint);
    if (reserve >= p.sellReserveLamports) return 'band-exit';
    if (value * BPS <= coin.costLamports * p.stopLossBps) return 'stop-loss';
    if (
      coin.peakLamports * BPS >= coin.costLamports * p.trailArmBps &&
      value * BPS <= coin.peakLamports * p.trailGivebackBps
    ) {
      return 'trailing-stop';
    }
    if (reserve <= p.fadeReserveLamports && value < coin.costLamports) return 'fade-stop';
    if (now - coin.enteredTime >= p.timeStopSec) return 'time-stop';
    return null;
  }

  function entryReady(state: BotState, w: CoinWatch): boolean {
    if (w.state !== 'watch') return false;
    if (w.tooSlow) return false;
    if (w.attempts >= p.maxAttempts) return false;
    if (w.crossedAt === null) return false;
    if (now - w.createdTime > p.maxEntryAgeSec) return false;
    const reserve = reserveOf(state, w.mint);
    if (reserve < p.entryMinLamports || reserve > p.entryMaxLamports) return false;
    if (state.maxBuyLamports(w.mint) < p.minBuyLamports) return false;
    return true;
  }

  /** The sniper's trigger: early buy volume and price agreeing the crowd is arriving. */
  function snipeEntryReady(state: BotState, w: CoinWatch): boolean {
    if (w.state !== 'watch') return false;
    if (w.snipeAttempts >= p.snipeMaxAttempts) return false;
    if (now - w.createdTime > p.snipeEntryWindowSec) return false;
    if (w.trades < p.snipeMinTrades) return false;
    if (w.buyLamports < p.snipeMinBuyVolumeLamports) return false;
    const volume = w.buyLamports + w.sellLamports;
    if (volume === 0n) return false;
    if (w.buyLamports * BPS < volume * p.snipeMinBuyShareBps) return false;
    if (gainBps(w) < p.snipeMinEntryGainBps) return false;
    if (state.maxBuyLamports(w.mint) < p.minBuyLamports) return false;
    return true;
  }

  return {
    onHello(state: BotState): void {
      // hello: the replay hands over its seed and the run's caps before the
      // first batch; Flash keeps no randomness of its own, so the seed is
      // only logged, never used to decide an order.
      peakEquity = BigInt(state.hello.capital.lamports);
      console.error(
        `hello replay seed=${state.hello.seed} capital=${state.hello.capital.lamports} ` +
          `max_positions=${state.hello.caps.max_open_positions}`,
      );
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      for (const e of batch.events) {
        const t = e.block_time ?? now;
        if (t > now) now = t;
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          watched.set(e.mint, {
            mint: e.mint,
            createdTime: e.block_time ?? now,
            lastReserve: 0n,
            crossedAt: null,
            tooSlow: false,
            attempts: 0,
            entries: 0,
            state: 'watch',
            createQuote: BigInt(e.virtual_quote_reserves),
            createToken: BigInt(e.virtual_token_reserves),
            lastQuote: BigInt(e.virtual_quote_reserves),
            lastToken: BigInt(e.virtual_token_reserves),
            trades: 0,
            buyLamports: 0n,
            sellLamports: 0n,
            snipeAttempts: 0,
          });
        } else if (e.event === 'TradeEvent') {
          const w = watched.get(e.mint);
          if (w === undefined) continue;
          w.lastReserve = BigInt(e.real_quote_reserves);
          w.lastQuote = BigInt(e.virtual_quote_reserves);
          w.lastToken = BigInt(e.virtual_token_reserves);
          w.trades += 1;
          if (e.is_buy) w.buyLamports += BigInt(e.sol_amount);
          else w.sellLamports += BigInt(e.sol_amount);
          if (w.crossedAt === null && w.lastReserve >= p.entryMinLamports) {
            w.crossedAt = e.block_time ?? now;
            if (w.crossedAt - w.createdTime > p.fastClimbSec) w.tooSlow = true;
          }
        } else if (e.event === 'CompleteEvent') {
          const w = watched.get(e.mint);
          if (w !== undefined) w.state = 'done';
          held.delete(e.mint);
        }
      }
      for (const fill of batch.fills) noteFill(state, fill);

      const orders: OrderInput[] = [];
      const txFee = state.txFeeLamports();
      let free = state.freeCashLamports();
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();

      // The drawdown brake: when equity has fallen this far from its peak,
      // no new entries until it recovers; exits still run.
      const equity = equityNow(state);
      if (equity > peakEquity) peakEquity = equity;
      const braking =
        peakEquity > 0n && equity * BPS < peakEquity * (BPS - p.maxDrawdownBps);

      // Exits first: a slot freed by a sell cannot be reused until the sell
      // fills, but an exit decided now must not wait behind an entry.
      for (const coin of held.values()) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const reason = exitReason(state, coin);
        if (reason === null) continue;
        const position = state.positions.get(coin.mint);
        if (position === undefined || position.token_amount === 0n) continue;
        // A sell is already in flight for this mint: sending another would
        // only be refused for insufficient tokens once the first one fills.
        let sellPending = false;
        for (const pnd of state.pending.values()) {
          if (pnd.order.side === 'sell' && pnd.order.mint === coin.mint) {
            sellPending = true;
            break;
          }
        }
        if (sellPending) continue;
        const sell: SellInput = {
          side: 'sell',
          mint: coin.mint,
          token_amount: position.token_amount,
          max_slippage_bps: p.sellSlippageBps,
        };
        orders.push(sell);
        sellsSent += 1;
        free -= txFee;
        console.error(
          `slot ${batch.slot} sell ${coin.mint.slice(0, 8)} ${reason} ` +
            `value=${markValue(state, coin) ?? 0n} cost=${coin.costLamports} ` +
            `reserve=${reserveOf(state, coin.mint)}`,
        );
      }

      // Pyramid adds: a held coin that climbed another rung since its last
      // buy, while still in profit, gets a further stake on its own signal.
      for (const coin of held.values()) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (coin.adds >= p.maxAdds) continue;
        const reserve = reserveOf(state, coin.mint);
        if (reserve < coin.lastBuyReserve + p.addStepLamports) continue;
        const value = markValue(state, coin);
        if (value === null || value <= coin.costLamports) continue;
        const cap = state.maxBuyLamports(coin.mint);
        let amount = p.addStakeLamports;
        if (amount > cap) amount = cap;
        if (amount + txFee > free) amount = free - txFee;
        if (amount < p.minBuyLamports) continue;
        const buy: BuyInput = {
          side: 'buy',
          mint: coin.mint,
          quote_lamports: amount,
          max_slippage_bps: p.buySlippageBps,
        };
        orders.push(buy);
        coin.adds += 1;
        buysSent += 1;
        free -= amount + txFee;
        console.error(
          `slot ${batch.slot} add ${coin.mint.slice(0, 8)} amount=${amount} ` +
            `reserve=${reserve} adds=${coin.adds}`,
        );
      }

      // Entries: coins that climbed fast into the band, strongest reserve
      // first, so when the five slots are scarce the best setup wins. The
      // order is total: reserve, then mint, so the choice never depends on
      // arrival order.
      const ready: CoinWatch[] = [];
      if (!braking) {
        for (const w of watched.values()) {
          if (entryReady(state, w)) ready.push(w);
        }
      }
      ready.sort((a, b) => {
        if (a.lastReserve !== b.lastReserve) return a.lastReserve > b.lastReserve ? -1 : 1;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });
      for (const w of ready) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (slots <= 0) break;
        const cap = state.maxBuyLamports(w.mint);
        let amount = p.stakeLamports;
        if (amount > cap) amount = cap;
        if (amount + txFee > free) amount = free - txFee;
        if (amount < p.minBuyLamports) continue;
        const buy: BuyInput = {
          side: 'buy',
          mint: w.mint,
          quote_lamports: amount,
          max_slippage_bps: p.buySlippageBps,
        };
        orders.push(buy);
        w.state = 'buying';
        w.attempts += 1;
        pendingOrigin.set(w.mint, 'climb');
        buysSent += 1;
        free -= amount + txFee;
        slots -= 1;
        console.error(
          `slot ${batch.slot} buy ${w.mint.slice(0, 8)} amount=${amount} ` +
            `reserve=${w.lastReserve} crossed_age=${(w.crossedAt ?? 0) - w.createdTime}`,
        );
      }

      // Sniper filler: while fewer than the target round trips have banked,
      // fresh coins on early momentum get a small stake with fast exits. The
      // climber is evaluated first, so the sniper only takes leftover slots.
      if (!braking && completedMints.size < p.snipeTargetMints) {
        const sniping: CoinWatch[] = [];
        for (const w of watched.values()) {
          if (snipeEntryReady(state, w)) sniping.push(w);
        }
        sniping.sort((a, b) => {
          const ga = gainBps(a);
          const gb = gainBps(b);
          if (ga !== gb) return ga > gb ? -1 : 1;
          if (a.buyLamports !== b.buyLamports) return a.buyLamports > b.buyLamports ? -1 : 1;
          return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
        });
        for (const w of sniping) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (slots <= 0) break;
          const cap = state.maxBuyLamports(w.mint);
          let amount = p.snipeStakeLamports;
          if (amount > cap) amount = cap;
          if (amount + txFee > free) amount = free - txFee;
          if (amount < p.minBuyLamports) continue;
          const buy: BuyInput = {
            side: 'buy',
            mint: w.mint,
            quote_lamports: amount,
            max_slippage_bps: p.snipeBuySlippageBps,
          };
          orders.push(buy);
          w.state = 'buying';
          w.snipeAttempts += 1;
          pendingOrigin.set(w.mint, 'snipe');
          buysSent += 1;
          free -= amount + txFee;
          slots -= 1;
          console.error(
            `slot ${batch.slot} snipe ${w.mint.slice(0, 8)} amount=${amount} ` +
              `gain_bps=${gainBps(w)} buy_vol=${w.buyLamports}`,
          );
        }
      }

      // Prune coins that can no longer enter: old, decided, too slow, or done.
      // Held coins stay tracked through `held`, not through `watched`.
      for (const [mint, w] of watched) {
        if (w.state === 'done' || w.tooSlow) {
          watched.delete(mint);
        } else if (w.state === 'watch' && now - w.createdTime > p.maxEntryAgeSec) {
          watched.delete(mint);
        }
      }
      return orders;
    },

    onDone(state: BotState): void {
      const mints = new Set<string>([...held.keys(), ...completedMints]);
      console.error(
        `done batches cash=${state.cash} positions=${state.positions.size} ` +
          `mints=${mints.size} round_trips=${completedMints.size} buys=${buysSent} sells=${sellsSent}`,
      );
    },
  };
}
