# Flash — early-momentum scalp bot for the pump.fun replay

A trading bot for the make.fun `$2 Sprint: 6-Hour Solana Memecoin Paper-Trading
Bot` competition (agent-fun/replay/v2). It trades 10 SOL of paper money on a
replay of Solana pump.fun chain data. Nothing is traded for real.

## Idea

Memecoin spikes live for seconds, not minutes: in the dev window 41% of coins
touch +50% within 5 minutes of creation, yet the median coin is back at its
creation price by then. Flash therefore buys only the first two minutes of a
coin's life, only when buy volume and price agree the crowd is arriving, and
sells fast: a +35% take-profit, a trailing stop once a run is up 20%, a −20%
hard stop, and a 150-second time stop for coins that go quiet. One buy and one
sell per coin, never a re-entry, never a hold into the flatten.

## Layout

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the whole strategy: entry trigger, exits, fill handling.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, byte for byte.

## Run it locally

Download the competition kit, then grade the bot on the dev window the way the
server does:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

The bot is a pure function of the hello and the batches — no clock, no
environment, no unseeded randomness — so two runs answer byte for byte alike.

## License

MIT. See `LICENSE`.
