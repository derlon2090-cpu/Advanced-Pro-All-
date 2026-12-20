import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateOtpProof } from '../lib/otp-proof.js';

const data = (mime, bytes) => `data:${mime};base64,${bytes.toString('base64')}`;
const jpeg = Buffer.concat([Buffer.from([255,216,255,224]),Buffer.alloc(24),Buffer.from([255,217])]);
const png = Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),Buffer.alloc(24)]);
const webp = Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WEBP'),Buffer.alloc(24)]);

test('OTP reset proof is mandatory and limited to matching image signatures', () => {
  assert.deepEqual(validateOtpProof(),{ok:false,status:400,code:'PROOF_IMAGE_REQUIRED'});
  for (const [mime,bytes] of [['image/jpeg',jpeg],['image/png',png],['image/webp',webp]]) {
    const checked=validateOtpProof(data(mime,bytes));
    assert.equal(checked.ok,true,mime);
    assert.equal(checked.mime,mime);
    assert.match(checked.hash,/^[a-f0-9]{64}$/);
  }
  for (const value of [data('image/svg+xml',Buffer.from('<svg/>')),data('application/pdf',Buffer.from('%PDF-1.7')),data('image/png',Buffer.from('not an image at all')),data('image/jpeg',png)])
    assert.equal(validateOtpProof(value).code,'INVALID_PROOF_IMAGE');
  assert.equal(validateOtpProof(data('image/png',Buffer.concat([png,Buffer.alloc(1024*1024)]))).code,'IMAGE_TOO_LARGE');
});

test('the OTP form and admin ticket use the protected proof route', async () => {
  const [client,portal,admin,track]=await Promise.all([
    readFile(new URL('../lib/otp-client.js',import.meta.url),'utf8'),
    readFile(new URL('../ui/crunchyroll-portal.html',import.meta.url),'utf8'),
    readFile(new URL('../ui/admin-dashboard.html',import.meta.url),'utf8'),
    readFile(new URL('../api/public/track.js',import.meta.url),'utf8'),
  ]);
  assert.match(portal,/data-proof-input[^>]*accept="image\/jpeg,image\/png,image\/webp"/);
  assert.match(portal,/data-reset-submit disabled/);
  assert.match(client,/canvas\.toBlob/);
  assert.match(client,/form\.onpaste/);
  assert.match(client,/proof=null/);
  assert.match(track,/PROOF_IMAGE_REQUIRED|validateOtpProof/);
  assert.match(admin,/otp-reset-proof/);
  assert.match(admin,/data-otp-removed/);
});
