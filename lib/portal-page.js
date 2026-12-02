import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { getMaintenanceMode, maintenancePage } from './maintenance-mode.js';
import { setHtmlSecurityHeaders } from './security-headers.js';

const files = Object.freeze({ home: 'home.html', hub: 'customer-hub.html', anime: 'crunchyroll.html', gpt: 'chatgpt.html', warranty: 'compensate.html' });
const portalCacheControl = 'no-store, no-cache, must-revalidate';
export async function servePortalPage(request, response, portal) {
  setHtmlSecurityHeaders(response);
  const maintenance = await getMaintenanceMode(request);
  if (maintenance.enabled) {
    return response.status(503).setHeader('Retry-After', '30').setHeader('Cache-Control', portalCacheControl)
      .setHeader('Content-Type', 'text/html; charset=utf-8').send(maintenancePage(maintenance));
  }
  const pathname = new URL(request.url || '/', 'https://advpro.app').pathname;
  const directOrderPath = /^\/[a-zA-Z0-9_-]{16,128}\/?$/.test(pathname);
  const file = portal === 'home' && (pathname.startsWith('/track/') || directOrderPath) ? 'track.html' : files[portal];
  const html = await readFile(resolve(process.cwd(), 'public', file), 'utf8');
  return response.status(200).setHeader('Cache-Control', portalCacheControl)
    .setHeader('Content-Type', 'text/html; charset=utf-8').send(html);
}
