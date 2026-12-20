import { createHash } from 'node:crypto';

const types = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const imageType = bytes => {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return types.jpeg;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return types.png;
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return types.webp;
  return null;
};

export function validateOtpProof(value) {
  if (!value) return { ok: false, status: 400, code: 'PROOF_IMAGE_REQUIRED' };
  if (typeof value !== 'string') return { ok: false, status: 400, code: 'INVALID_PROOF_IMAGE' };
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return { ok: false, status: 400, code: 'INVALID_PROOF_IMAGE' };
  if (match[2].length > Math.ceil(1024 * 1024 * 4 / 3) + 4) return { ok: false, status: 413, code: 'IMAGE_TOO_LARGE' };
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > 1024 * 1024) return { ok: false, status: 413, code: 'IMAGE_TOO_LARGE' };
  if (bytes.length < 16 || bytes.toString('base64') !== match[2] || imageType(bytes) !== match[1])
    return { ok: false, status: 400, code: 'INVALID_PROOF_IMAGE' };
  return { ok: true, mime: match[1], data: value, hash: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
}
