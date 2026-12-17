import test from 'node:test';
import assert from 'node:assert/strict';
import { explainIssueWithDeepSeek } from '../lib/deepseek-explainer.js';
import { ERROR_MESSAGES } from '../lib/error-messages.js';

test('all customer error codes return local Arabic guidance without a network request', async () => {
  for (const code of ['NOT_FOUND','RECENT_ORDER_SYNCING','RATE_LIMITED','PORTAL_NONE','WRONG_PORTAL','SUBSCRIPTION_EXPIRED','AWAITING_RESTOCK','TEMP_UNAVAILABLE']) {
    assert.ok(ERROR_MESSAGES[code]);
    const result = await explainIssueWithDeepSeek({code}, {fetcher:()=>{throw Error('network called')}});
    assert.equal(result.source,'local');
    assert.ok(result.message.length > 5);
    assert.ok(result.actionHint.length > 5);
  }
});
