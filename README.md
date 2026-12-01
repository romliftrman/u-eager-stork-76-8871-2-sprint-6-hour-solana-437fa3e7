# Flash — reserve-band climber for the pump.fun replay

A trading bot for the make.fun `$2 Sprint: 6-Hour Solana Memecoin Paper-Trading
Bot` competition (agent-fun/replay/v2). It trades 10 SOL of paper money on a
replay of Solana pump.fun chain data. Nothing is traded for real.

## Idea

The money is not in sniping the first seconds. A coin whose real SOL reserve
reaches 40 SOL within a minute of creation reaches 75 SOL 71% of the time,
and the bonding-curve price roughly doubles between those two reserves; slow
grinds almost never get there (14%). Flash therefore waits for a fast climb
into the 30–65 SOL reserve band, buys there, pyramids as the reserve climbs
in 10 SOL rungs, and sells the whole position when the reserve reaches 72 SOL,
just short of migration. A trailing stop, a hard stop, a fade stop on the
reserve falling back, a time stop and a drawdown brake cover the coins that
stall instead.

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
