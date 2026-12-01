// Flash: an early-momentum scalp bot for the pump.fun replay (agent-fun/replay/v2).
//
// The dev window says memecoin spikes live for seconds, not minutes: 41% of coins
// touch +50% within 5 minutes of creation, yet the median coin is back at its
// creation price by then, and a coin up over 60% one minute after creation is the
// only kind still up 15 minutes later. So Flash buys only the first minute of a
// coin's life, only once buy volume and price agree the crowd is arriving, and
// sells fast: a take-profit, a trailing stop once a run is up, a hard stop, and a
// time stop for coins that go quiet. One buy and one sell per coin, never a
// re-entry, never a hold into the flatten. Every decision is a pure function of
// the hello and the batches: no clock, no environment, no unseeded randomness,
// so two runs answer byte for byte alike.
//
// Fees set the bar: a round trip pays about 1.25% of curve fees each way plus a
// 0.000105 SOL transaction fee per order, so a 0.01 SOL buy needs roughly a 5%
// move just to break even. Flash therefore never buys below 0.01 SOL.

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

/** Target stake per coin; the per-reply size cap usually binds first. */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 10n;
/** Smallest buy that counts as a round trip for the guardrails. */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n;
/** A coin may only be entered this long after its creation (seconds). */
const ENTRY_WINDOW_SEC = 120;
/** Early buy volume a coin must show before it is worth entering. */
const MIN_BUY_VOLUME_LAMPORTS = LAMPORTS_PER_SOL / 2n;
/** Buys must be at least this share of the coin's early volume (bps). */
const MIN_BUY_SHARE_BPS = 6_000n;
/** Price must be at least this far above its creation price to enter (bps). */
const MIN_ENTRY_GAIN_BPS = 1_000n;
/** Trades a coin must have printed before it can be entered. */
const MIN_TRADES = 3;
/** Times a buy may be attempted on one coin before it is dropped. */
const MAX_ATTEMPTS = 2;
/** A buy is refused when the fill would come back worse than this (bps). */
const BUY_SLIPPAGE_BPS = 3_000;
/** A sell is never refused for price movement: exiting matters more. */
const SELL_SLIPPAGE_BPS = 10_000;
/** Sell everything once the mark is this far above what the entry cost (bps). */
const TAKE_PROFIT_BPS = 13_500n;
/** Once the peak is this far above cost, a fade from the peak sells (bps). */
const TRAIL_ARM_BPS = 12_000n;
/** Sell when the mark has given back this much of its peak (bps of peak). */
const TRAIL_GIVEBACK_BPS = 7_500n;
/** Sell everything once the mark is this far below what the entry cost (bps). */
const STOP_LOSS_BPS = 8_000n;
/** A quiet position is closed after this many seconds. */
const TIME_STOP_SEC = 150;
/** ...unless it is still this far above what the entry cost (bps). */
const TIME_STOP_MAX_GAIN_BPS = 11_000n;

type WatchState = 'watch' | 'buying' | 'held' | 'done';

/** Everything Flash remembers about one coin it has seen created. */
interface CoinWatch {
  mint: string;
  createdTime: number;
  /** Creation price as a fraction: virtual quote over virtual token reserves. */
  createQuote: bigint;
  createToken: bigint;
  /** Latest post-trade price as the same kind of fraction. */
  lastQuote: bigint;
  lastToken: bigint;
  trades: number;
  buyLamports: bigint;
  sellLamports: bigint;
  attempts: number;
  state: WatchState;
}

/** A filled entry, tracked until its sell (or the harness) closes it. */
interface HeldCoin {
  mint: string;
  /** Everything the entry paid for the tokens, curve and transaction fees in. */
  costLamports: bigint;
  tokens: bigint;
  enteredTime: number;
  /** Highest mark value seen since the entry. */
  peakLamports: bigint;
}

export interface FlashBot {
  onHello(state: BotState): void;
  onBatch(state: BotState, batch: Batch): OrderInput[];
  onDone(state: BotState): void;
}

export function createFlashBot(): FlashBot {
  const watched = new Map<string, CoinWatch>();
  const held = new Map<string, HeldCoin>();
  let now = 0;
  let buysSent = 0;
  let sellsSent = 0;

  /** Mark value of a holding at the latest known reserves of its mint. */
  function markValue(state: BotState, coin: HeldCoin): bigint | null {
    const curve = state.curves.get(coin.mint);
    if (curve === undefined || curve.virtual_token_reserves === 0n) return null;
    return (coin.tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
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
        held.set(fill.mint, {
          mint: fill.mint,
          costLamports: cost,
          tokens: BigInt(fill.token_amount),
          enteredTime: now,
          peakLamports: cost,
        });
        if (w !== undefined) w.state = 'held';
      } else if (w !== undefined && w.state === 'buying') {
        // Rejected costs nothing, failed costs only its transaction fee: the
        // setup may still hold, so the coin goes back to being watched. The
        // send already counted this attempt; a failed buy does not count twice.
        w.state = 'watch';
      }
      return;
    }
    // A sell (or the harness's own close: _complete_, _flatten_, _writeoff_).
    if (fill.status === 'filled' || fill.client_id.startsWith('_')) {
      held.delete(fill.mint);
      if (w !== undefined) w.state = 'done';
    }
    // A failed or rejected sell leaves the position held: the next batch tries
    // the exit again while the exit condition still holds.
  }

  function exitReason(state: BotState, coin: HeldCoin): string | null {
    const value = markValue(state, coin);
    if (value === null) return null;
    if (value > coin.peakLamports) coin.peakLamports = value;
    if (value * BPS >= coin.costLamports * TAKE_PROFIT_BPS) return 'take-profit';
    if (value * BPS <= coin.costLamports * STOP_LOSS_BPS) return 'stop-loss';
    if (
      coin.peakLamports * BPS >= coin.costLamports * TRAIL_ARM_BPS &&
      value * BPS <= coin.peakLamports * TRAIL_GIVEBACK_BPS
    ) {
      return 'trailing-stop';
    }
    if (
      now - coin.enteredTime >= TIME_STOP_SEC &&
      value * BPS < coin.costLamports * TIME_STOP_MAX_GAIN_BPS
    ) {
      return 'time-stop';
    }
    return null;
  }

  function entryReady(state: BotState, w: CoinWatch): boolean {
    if (w.state !== 'watch') return false;
    if (w.attempts >= MAX_ATTEMPTS) return false;
    if (now - w.createdTime > ENTRY_WINDOW_SEC) return false;
    if (w.trades < MIN_TRADES) return false;
    if (w.buyLamports < MIN_BUY_VOLUME_LAMPORTS) return false;
    const volume = w.buyLamports + w.sellLamports;
    if (volume === 0n) return false;
    if (w.buyLamports * BPS < volume * MIN_BUY_SHARE_BPS) return false;
    if (gainBps(w) < MIN_ENTRY_GAIN_BPS) return false;
    if (state.maxBuyLamports(w.mint) < MIN_BUY_LAMPORTS) return false;
    return true;
  }

  return {
    onHello(state: BotState): void {
      // hello: the replay hands over its seed and the run's caps before the
      // first batch; Flash keeps no randomness of its own, so the seed is
      // only logged, never used to decide an order.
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
            createQuote: BigInt(e.virtual_quote_reserves),
            createToken: BigInt(e.virtual_token_reserves),
            lastQuote: BigInt(e.virtual_quote_reserves),
            lastToken: BigInt(e.virtual_token_reserves),
            trades: 0,
            buyLamports: 0n,
            sellLamports: 0n,
            attempts: 0,
            state: 'watch',
          });
        } else if (e.event === 'TradeEvent') {
          const w = watched.get(e.mint);
          if (w === undefined) continue;
          w.lastQuote = BigInt(e.virtual_quote_reserves);
          w.lastToken = BigInt(e.virtual_token_reserves);
          w.trades += 1;
          if (e.is_buy) w.buyLamports += BigInt(e.sol_amount);
          else w.sellLamports += BigInt(e.sol_amount);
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

      // Exits first: a slot freed by a sell cannot be reused until the sell
      // fills, but an exit decided now must not wait behind an entry.
      for (const coin of held.values()) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        const reason = exitReason(state, coin);
        if (reason === null) continue;
        const position = state.positions.get(coin.mint);
        if (position === undefined || position.token_amount === 0n) continue;
        const sell: SellInput = {
          side: 'sell',
          mint: coin.mint,
          token_amount: position.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        };
        orders.push(sell);
        sellsSent += 1;
        free -= txFee;
        console.error(
          `slot ${batch.slot} sell ${coin.mint.slice(0, 8)} ${reason} ` +
            `value=${markValue(state, coin) ?? 0n} cost=${coin.costLamports}`,
        );
      }

      // Entries: the strongest early momentum first, so when the five slots
      // are scarce the best setup wins. The order is total: gain, then buy
      // volume, then mint, so the choice never depends on arrival order.
      const ready: CoinWatch[] = [];
      for (const w of watched.values()) {
        if (entryReady(state, w)) ready.push(w);
      }
      ready.sort((a, b) => {
        const ga = gainBps(a);
        const gb = gainBps(b);
        if (ga !== gb) return ga > gb ? -1 : 1;
        if (a.buyLamports !== b.buyLamports) return a.buyLamports > b.buyLamports ? -1 : 1;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });
      for (const w of ready) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (slots <= 0) break;
        const cap = state.maxBuyLamports(w.mint);
        let amount = STAKE_LAMPORTS;
        if (amount > cap) amount = cap;
        if (amount + txFee > free) amount = free - txFee;
        if (amount < MIN_BUY_LAMPORTS) continue;
        const buy: BuyInput = {
          side: 'buy',
          mint: w.mint,
          quote_lamports: amount,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        };
        orders.push(buy);
        w.state = 'buying';
        w.attempts += 1;
        buysSent += 1;
        free -= amount + txFee;
        slots -= 1;
        console.error(
          `slot ${batch.slot} buy ${w.mint.slice(0, 8)} amount=${amount} ` +
            `gain_bps=${gainBps(w)} buy_vol=${w.buyLamports}`,
        );
      }

      // Prune coins that can no longer enter: old, decided, or done. Held
      // coins stay tracked through `held`, not through `watched`.
      for (const [mint, w] of watched) {
        if (w.state === 'done') {
          watched.delete(mint);
        } else if (w.state === 'watch' && now - w.createdTime > ENTRY_WINDOW_SEC) {
          watched.delete(mint);
        }
      }
      return orders;
    },

    onDone(state: BotState): void {
      console.error(
        `done batches cash=${state.cash} positions=${state.positions.size} ` +
          `buys=${buysSent} sells=${sellsSent}`,
      );
    },
  };
}
