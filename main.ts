// Entry point for btc-race-24h-20261201-1800: one Ladder, fed bar by bar
// through the make.fun bars-replay shim. The shim owns the wire
// protocol; the strategy owns every trading decision.
import { runBars } from './vendor/makefun-bars.ts';
import { Ladder } from './strategy.ts';

const bot = new Ladder();
await runBars({
  onBatch(state, batch) {
    return bot.decide(state, batch);
  },
});
