import test from 'node:test';
import assert from 'node:assert/strict';
import { adminActionSchemas, validateActionBody } from '../lib/action-schema.js';

const sampleUuid = '00000000-0000-4000-8000-000000000000';

test('accepts valid IMAP admin action payloads', () => {
  assert.equal(validateActionBody({ action: 'connect_imap', accountId: sampleUuid, appPassword: 'abcdefghijklmnop' }, adminActionSchemas), null);
  assert.equal(validateActionBody({ action: 'verify_imap_credentials', email: 'test@gmail.com', appPassword: 'abcd efgh ijkl mnop' }, adminActionSchemas), null);
  assert.equal(validateActionBody({ action: 'check_imap_encryption', accountId: sampleUuid }, adminActionSchemas), null);
  assert.equal(validateActionBody({ action: 'test_imap_connection', accountId: sampleUuid }, adminActionSchemas), null);
  assert.equal(validateActionBody({ action: 'disconnect_imap', accountId: sampleUuid }, adminActionSchemas), null);
});

test('rejects unknown fields on IMAP admin actions', () => {
  for (const body of [
    { action: 'connect_imap', accountId: sampleUuid, appPassword: 'abcdefghijklmnop', extra: 'x' },
    { action: 'verify_imap_credentials', email: 'test@gmail.com', appPassword: 'abcdefghijklmnop', extra: 'x' },
    { action: 'check_imap_encryption', accountId: sampleUuid, extra: 'x' },
    { action: 'test_imap_connection', accountId: sampleUuid, extra: 'x' },
    { action: 'disconnect_imap', accountId: sampleUuid, extra: 'x' },
  ]) {
    assert.equal(validateActionBody(body, adminActionSchemas), 'body.extra');
  }
});

test('rejects missing or non-object action bodies', () => {
  assert.equal(validateActionBody(null, adminActionSchemas), 'action');
  assert.equal(validateActionBody([], adminActionSchemas), 'action');
  assert.equal(validateActionBody({ action: 'unknown_imap_action' }, adminActionSchemas), 'action');
});
