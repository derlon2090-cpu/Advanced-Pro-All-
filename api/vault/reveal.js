import track from '../public/track.js';
import { vaultRevealCall } from '../../lib/vault-route.js';

export default function handler(request, response) {
  if (request.method !== 'POST') return response.status(405).json({ code:'METHOD_NOT_ALLOWED' });
  request[vaultRevealCall] = true;
  request.query = { ...request.query, _route:'vault-reveal' };
  return track(request, response);
}
