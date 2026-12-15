// Relay Dec15 entrypoint: graduation-run + first-light + compliance probe.
// See strategy.ts for the lane design and parameters.

import { runBot } from './vendor/makefun-bot.ts';
import { Relay } from './strategy.ts';

const relay = new Relay();

await runBot({
  onBatch(state, batch) {
    return relay.onBatch(state, batch);
  },
});
