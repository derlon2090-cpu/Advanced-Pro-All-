import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/webhooks/salla.js';

function response() {
  return {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

test('Salla OAuth callback fails closed without a strong state secret', async () => {
  const previous = process.env.SALLA_OAUTH_STATE;
  try {
    for (const state of [undefined, 'short']) {
      if (state === undefined) delete process.env.SALLA_OAUTH_STATE;
      else process.env.SALLA_OAUTH_STATE = state;
      const result = response();
      await handler({ method:'GET', query:{ _route:'oauth-callback', code:'test-code' } }, result);
      assert.equal(result.statusCode, 503);
    }
    process.env.SALLA_OAUTH_STATE = 'a'.repeat(32);
    const result = response();
    await handler({ method:'GET', query:{ _route:'oauth-callback', code:'test-code', state:'wrong' } }, result);
    assert.equal(result.statusCode, 403);
  } finally {
    if (previous === undefined) delete process.env.SALLA_OAUTH_STATE;
    else process.env.SALLA_OAUTH_STATE = previous;
  }
});
