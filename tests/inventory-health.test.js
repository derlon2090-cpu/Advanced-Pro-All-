import test from 'node:test';
import assert from 'node:assert/strict';
import { inventoryHealth } from '../lib/cron-handlers.js';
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

test('inventory still reconciles seats without reading credentials or clearing IMAP quarantine', async t => {
  for(const [key,value] of Object.entries({SUPABASE_URL:'https://db.test',SUPABASE_SERVICE_ROLE_KEY:'test',CRON_SECRET:'worker'})){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>old===undefined?delete process.env[key]:process.env[key]=old);
  }
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,options={})=>{
    requests.push({url,method:options.method});
    if(url.includes('/email_accounts?'))return Response.json(['available','quarantined'].map((operational_status,i)=>({
      id:String(i),service_type:'crunchyroll',operational_status,is_active:true,account_assignments:[],
    })));
    return Response.json([]);
  });
  const res={status(code){this.code=code;return this},setHeader(){return this},json(data){this.body=data}};
  await inventoryHealth({method:'GET',headers:{authorization:'Bearer worker'}},res);
  assert.equal(res.code,200);
  assert.deepEqual(res.body.results.map(row=>row.status),['on_demand','quarantined']);
  assert.ok(requests.some(r=>r.url.endsWith('/rpc/fill_crunchyroll_waitlist')));
  assert.ok(requests.every(r=>!r.url.includes('/email_accounts?') ||
    (!/imap_app_password_enc|encrypted_connection/.test(r.url)&&r.method!=='PATCH')));
});
