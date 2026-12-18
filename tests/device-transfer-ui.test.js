import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('an exhausted device transfer hides the proof form and offers another order lookup', async () => {
  const source = await readFile(new URL('../lib/order-progress.js', import.meta.url), 'utf8');
  assert.match(source, /const canTransfer = data\.code === 'DEVICE_MISMATCH'[\s\S]*?data\.can_reset_device === true/);
  assert.match(source, /const transferUsed = data\.code === 'DEVICE_MISMATCH' && !canTransfer/);
  assert.match(source, /const transferExhausted = data\.code === 'DEVICE_MISMATCH'[\s\S]*?data\.resets_limit/);
  assert.match(source, /form\?\.toggleAttribute\('hidden', !\(canTransfer \|\| canClaim\)\)/);
  assert.match(source, /used\?\.toggleAttribute\('hidden', !transferUsed\)/);
  assert.match(source, /confirmationRow\?\.toggleAttribute\('hidden', !canTransfer\)/);
  assert.match(source, /support\?\.toggleAttribute\('hidden', transferExhausted\)/);
  assert.match(source, /other\.hidden = false/);
  assert.match(source, /if \(support\) support\.href = 'https:\/\/wa\.me\//);
});
