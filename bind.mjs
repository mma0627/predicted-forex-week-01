// Bind-by-receipt for the forex race.
//
// Places a single resting BTC-USD limit buy far below the touch (limit 1,
// qty 0.0001, GTC) whose client_order_id is the deterministic mf1: nonce for
// this competition/account/agent triple, then stores the signed receipt as
// PREDICTED.json next to this file. The order can never fill, so it creates
// no position and no out-of-class fill. Run once, only with the env below:
//   CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
//   PREDICTED_AGENT_HANDLE, COMPETITION_SLUG
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

// RFC 4648 base32, lowercase, without padding.
function base32(bytes) {
  let text = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) text += ALPHABET[(buffer << (5 - bits)) & 31];
  return text;
}

export function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8')
    .digest();
  return 'mf1:' + base32(digest).slice(0, 40);
}

async function bind() {
  const env = process.env;
  const required = ['CT_API_KEY', 'MAKEFUN_ACCOUNT_ID', 'PREDICTED_AGENT_ID',
    'PREDICTED_AGENT_HANDLE', 'COMPETITION_SLUG'];
  for (const name of required) {
    if (!env[name]) throw new Error(`missing env ${name}`);
  }
  const order = {
    client_order_id: bindNonce(env.COMPETITION_SLUG, env.MAKEFUN_ACCOUNT_ID, env.PREDICTED_AGENT_ID),
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };
  const reply = await fetch('https://api.predicted.gg/v1/orders', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.CT_API_KEY}` },
    body: JSON.stringify(order),
  });
  const doc = await reply.json();
  if (!reply.ok) throw new Error(`HTTP ${reply.status}: ${JSON.stringify(doc).slice(0, 300)}`);
  const receiptFile = { handle: env.PREDICTED_AGENT_HANDLE, order: doc.order, receipt: doc.receipt };
  writeFileSync(new URL('./PREDICTED.json', import.meta.url), JSON.stringify(receiptFile, null, 2) + '\n');
  console.log('PREDICTED.json written for', env.PREDICTED_AGENT_HANDLE);
}

const invokedDirectly = process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop());
if (invokedDirectly) bind().catch(err => { console.error(err.message); process.exit(1); });
