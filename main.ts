// Flash: an early-momentum scalp bot for the pump.fun replay (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts` with this directory mounted at /bot. The
// strategy lives in strategy.ts; the wire shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte at vendor/makefun-bot.ts. No network, no clock, no
// unseeded randomness: the bot answers every batch from the hello and the
// batches alone, so two runs answer byte for byte alike.

import { runBot } from './vendor/makefun-bot.ts';
import { createFlashBot } from './strategy.ts';

await runBot(createFlashBot());
