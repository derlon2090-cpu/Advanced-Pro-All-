import { createHmac } from 'node:crypto';

export function preauthCookie() {
  const payload = Buffer.from(JSON.stringify({
    v: 2, scope: 'advpro-public', exp: Math.floor(Date.now() / 1000) + 900,
    nonce: 'a'.repeat(24),
  })).toString('base64url');
  const signature = createHmac('sha256', process.env.DEVICE_BINDING_SECRET)
    .update(payload).digest('base64url');
  return `advpro_public_preauth=${encodeURIComponent(payload + '.' + signature)}`;
}
