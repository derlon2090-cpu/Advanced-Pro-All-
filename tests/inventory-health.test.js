import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pingImapAccount } from '../lib/inventory-health.js';
import { encryptImapSecret } from '../lib/gmail-imap.js';

test('pingImapAccount returns imap_not_configured when neither credential column is set', async () => {
  const res = await pingImapAccount({ mailbox_alias: 'test@gmail.com' });
  assert.deepEqual(res, { ok: null, reason: 'imap_not_configured' });
});

test('pingImapAccount reports missing_key when imap_app_password_enc exists without IMAP_ENCRYPTION_KEY', async () => {
  const prev = process.env.IMAP_ENCRYPTION_KEY;
  try {
    delete process.env.IMAP_ENCRYPTION_KEY;
    const res = await pingImapAccount({
      mailbox_alias: 'test@gmail.com',
      imap_app_password_enc: 'enc:placeholder',
    });
    assert.deepEqual(res, { ok: false, reason: 'missing_key' });
  } finally {
    if (prev === undefined) delete process.env.IMAP_ENCRYPTION_KEY;
    else process.env.IMAP_ENCRYPTION_KEY = prev;
  }
});

test('pingImapAccount reports decrypt_failed for invalid imap_app_password_enc payload', async () => {
  const prev = process.env.IMAP_ENCRYPTION_KEY;
  try {
    process.env.IMAP_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    const res = await pingImapAccount({
      mailbox_alias: 'test@gmail.com',
      imap_app_password_enc: 'invalid-payload',
    });
    assert.deepEqual(res, { ok: false, reason: 'decrypt_failed' });
  } finally {
    if (prev === undefined) delete process.env.IMAP_ENCRYPTION_KEY;
    else process.env.IMAP_ENCRYPTION_KEY = prev;
  }
});

test('pingImapAccount blocks non-Gmail alias for imap_app_password_enc before opening TLS socket', async () => {
  const prev = process.env.IMAP_ENCRYPTION_KEY;
  try {
    const key = Buffer.alloc(32, 9).toString('base64');
    process.env.IMAP_ENCRYPTION_KEY = key;
    const enc = encryptImapSecret('abcd efgh ijkl mnop', key);
    const res = await pingImapAccount({
      mailbox_alias: 'user@example.com',
      imap_app_password_enc: enc,
    });
    assert.deepEqual(res, { ok: false, reason: 'imap_host_blocked' });
  } finally {
    if (prev === undefined) delete process.env.IMAP_ENCRYPTION_KEY;
    else process.env.IMAP_ENCRYPTION_KEY = prev;
  }
});

test('pingImapAccount rejects control chars in alias before opening TLS socket', async () => {
  const prev = process.env.IMAP_ENCRYPTION_KEY;
  try {
    const key = Buffer.alloc(32, 5).toString('base64');
    process.env.IMAP_ENCRYPTION_KEY = key;
    const enc = encryptImapSecret('abcd efgh ijkl mnop', key);
    const res = await pingImapAccount({
      mailbox_alias: 'bad\r\n@gmail.com',
      imap_app_password_enc: enc,
    });
    assert.equal(res.ok, false);
    assert.ok(['imap_host_blocked', 'imap_invalid_chars'].includes(res.reason));
  } finally {
    if (prev === undefined) delete process.env.IMAP_ENCRYPTION_KEY;
    else process.env.IMAP_ENCRYPTION_KEY = prev;
  }
});

test('cron-handlers selects imap_app_password_enc for both radar and inventory health jobs', () => {
  const src = readFileSync(new URL('../lib/cron-handlers.js', import.meta.url), 'utf8');
  const hits = src.match(/encrypted_connection,imap_app_password_enc/g) || [];
  assert.equal(hits.length, 2);
});