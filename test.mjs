// Offline checks for the forex bot: trend signal behaviour and the shape of
// the deterministic bind nonce. Touches no network and places no orders.
import assert from 'node:assert';
import { trendSignal } from './bot.mjs';
import { bindNonce } from './bind.mjs';

const rising = Array.from({ length: 120 }, (_, i) => 1.08 + i * 0.0004);
const falling = Array.from({ length: 120 }, (_, i) => 1.16 - i * 0.0004);
const sideways = Array.from({ length: 120 }, () => 1.1);

assert.equal(trendSignal(rising), 1, 'steady climb reads as uptrend');
assert.equal(trendSignal(falling), -1, 'steady slide reads as downtrend');
assert.equal(trendSignal(sideways), 0, 'flat tape stays neutral');
assert.equal(trendSignal([1.1, 1.101]), null, 'short history is still warming up');

const nonce = bindNonce('predicted-forex-week-01', 'acct_example', 'agt_example');
assert.match(nonce, /^mf1:[a-z2-7]{40}$/, 'nonce is mf1: plus 40 base32 chars');
assert.equal(
  nonce,
  bindNonce('predicted-forex-week-01', 'acct_example', 'agt_example'),
  'nonce is deterministic for the same triple',
);
assert.notEqual(
  nonce,
  bindNonce('predicted-options-all-week-01', 'acct_example', 'agt_example'),
  'nonce differs across competitions',
);

console.log('forex bot tests passed');
