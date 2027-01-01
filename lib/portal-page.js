import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { getMaintenanceMode, maintenancePage } from './maintenance-mode.js';
import { setHtmlSecurityHeaders } from './security-headers.js';
import { isOrderLinkToken, isTrackingToken } from './lookup-format.js';

const files = Object.freeze({ home: 'home.html', hub: 'customer-hub.html', anime: 'crunchyroll.html', gpt: 'chatgpt.html', warranty: 'compensate.html' });
const infoFiles = Object.freeze({ '/status':'status.html', '/privacy-security':'privacy-security.html', '/terms-warranty':'terms-warranty.html', '/support':'support.html' });
const maintenanceCacheControl = 'no-store, no-cache, must-revalidate';
// Keep edge hits fast without letting an expired document render after a release.
const portalCacheControl = 'public, max-age=0, s-maxage=15, must-revalidate';
const immediatePortalCacheControl = 'no-store, no-cache, must-revalidate';
const documentCache = new Map();
const readPortalDocument = file => {
  if (!documentCache.has(file)) documentCache.set(file, readFile(resolve(process.cwd(), 'public', file), 'utf8'));
  return documentCache.get(file);
};
export async function servePortalPage(request, response, portal) {
  setHtmlSecurityHeaders(response,portal==='anime');
  const pathname = new URL(request.url || '/', 'https://advpro.app').pathname.replace(/\/$/, '') || '/';
  const directOrderPath = portal === 'home' ? isOrderLinkToken(pathname.slice(1)) : isTrackingToken(pathname.slice(1));
  const trackingPath = /^\/track\/[a-zA-Z0-9_-]{16,128}\/?$/.test(pathname);
  const knownPath = portal === 'home'
    ? pathname === '/' || Boolean(infoFiles[pathname]) || directOrderPath || trackingPath
    : pathname === '/' || directOrderPath;
  if (!knownPath) return response.status(404).setHeader('Cache-Control','no-store')
    .setHeader('Content-Type','text/html; charset=utf-8').send(await readPortalDocument('404.html'));
  const maintenance = await getMaintenanceMode(request);
  if (maintenance.enabled) {
    return response.status(503).setHeader('Retry-After', '30').setHeader('Cache-Control', maintenanceCacheControl)
      .setHeader('Content-Type', 'text/html; charset=utf-8').send(maintenancePage(maintenance));
  }
  const file = portal === 'home' ? infoFiles[pathname] || (trackingPath || directOrderPath ? 'track.html' : files.home) : files[portal];
  const html = await readPortalDocument(file);
  const cacheControl = portal === 'anime' || portal === 'hub' ? immediatePortalCacheControl : portalCacheControl;
  return response.status(200).setHeader('Cache-Control', cacheControl)
    .setHeader('Content-Type', 'text/html; charset=utf-8').send(html);
}
