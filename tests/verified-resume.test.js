import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mergeVerifiedResumes } from '../lib/verified-resume.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('verified resume payload is encrypted and tied to the browser binding anchor', async () => {
  const source = await read('lib/verified-resume.js');
  assert.match(source, /advpro_verified_resume/);
  assert.match(source, /AES-GCM/);
  assert.match(source, /crypto\.subtle\.encrypt/);
  assert.match(source, /crypto\.subtle\.decrypt/);
  assert.match(source, /getBindAnchor\(payload\.tracking_token\)/);
  assert.match(source, /expiresAt <= Date\.now\(\)/);
  assert.match(source, /localStorage\.setItem\(storageKey, JSON\.stringify\(\{ v: 1, iv:/);
  assert.doesNotMatch(source, /localStorage\.setItem\(storageKey, JSON\.stringify\(payload\)/);
});

test('resume pill is mounted in the three requested lookup portals', async () => {
  const [shell, home, anime, gpt, track] = await Promise.all([
    read('ui/single-order-home-shell.html'),
    read('ui/single-order-home.html'),
    read('ui/crunchyroll-portal.html'),
    read('ui/chatgpt-portal.html'),
    read('ui/order-track.html'),
  ]);
  for (const page of [shell, anime, gpt]) assert.match(page, /id="verifiedResumeMount"/);
  for (const page of [home, anime, gpt]) assert.match(page, /mountVerifiedResume/);
  for (const page of [anime, gpt, track]) assert.match(page, /saveVerifiedResume/);
});

test('resume pill exposes the polished Arabic quick-entry copy', async () => {
  const source = await read('lib/verified-resume.js');
  assert.match(source, /اشتراكك الموثّق جاهز/);
  assert.match(source, /دخول سريع ←/);
  assert.match(source, /verified-resume-dismiss/);
  assert.match(source, /@media\(max-width:390px\)/);
});

test('quick switcher retains distinct active verified orders and replaces a duplicate', () => {
  const expires_at = new Date(Date.now() + 86400000).toISOString();
  const token = 'a'.repeat(24);
  const first = { order_number:'1001', tracking_token:token, expires_at };
  const second = { order_number:'1002', tracking_token:'b'.repeat(24), expires_at };
  assert.deepEqual(mergeVerifiedResumes(second, [first]).map(item => item.order_number), ['1002','1001']);
  assert.deepEqual(mergeVerifiedResumes({ ...first, product_title:'renewed' }, [second, first]).map(item => item.order_number), ['1001','1002']);
});
