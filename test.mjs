// Offline checks: slow trend, volatility gate/scale, bind nonce shape.
import assert from 'node:assert';
import { slowTrend, volGate, volScale } from './bot.mjs';
import { bindNonce } from './bind.mjs';
const rising = Array.from({ length: 200 }, (_, i) => 1.08 * (1 + i * 0.0002));
const falling = Array.from({ length: 200 }, (_, i) => 1.16 * (1 - i * 0.0002));
assert.ok(slowTrend(rising).gap > 0, 'climb: positive slow gap');
assert.ok(slowTrend(falling).gap < 0, 'slide: negative slow gap');
assert.equal(slowTrend([1.1, 1.101]), null, 'short history warming up');
assert.equal(volGate(0.0001), false, 'dead tape gated out');
assert.equal(volGate(0.001), true, 'calm tape passes');
assert.equal(volGate(0.01), false, 'storm tape gated out');
assert.ok(volScale(0.0004) > volScale(0.0016), 'quieter pair sizes larger');
assert.ok(volScale(0.0001) <= 1.5 && volScale(0.01) >= 0.5, 'scale clamped');
const nonce = bindNonce('predicted-forex-week-01', 'acct_example', 'agt_example');
assert.match(nonce, /^mf1:[a-z2-7]{40}$/, 'nonce shape');
assert.equal(nonce, bindNonce('predicted-forex-week-01', 'acct_example', 'agt_example'), 'deterministic');
console.log('forex bot tests passed');
