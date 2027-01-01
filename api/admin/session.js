import { authenticatedAdmin, clearSession, configured } from "../../lib/admin-auth.js";
import { enforceAdminHost } from "../../lib/host-routing.js";
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { guardAdminRequest, isCrossOriginAdminRequest } from '../../lib/admin-security.js';
import { setHtmlSecurityHeaders } from '../../lib/security-headers.js';


let cachedDashboardVersion = null;
async function getDashboardVersion() {
  if (cachedDashboardVersion) return cachedDashboardVersion;
  try {
    const raw = await readFile(resolve(process.cwd(), 'dist/admin-dashboard.js'), 'utf8');
    cachedDashboardVersion = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  } catch {
    cachedDashboardVersion = '1';
  }
  return cachedDashboardVersion;
}

export default async function handler(request, response) {
  if (enforceAdminHost(request, response)) return;
  const page = request.query?._route === 'admin-page' && ['GET', 'HEAD'].includes(request.method);
  const dashboardJs = request.query?._route === 'dashboard-js' && ['GET', 'HEAD'].includes(request.method);
  const identity=await guardAdminRequest(request, response, { page, issueBrowser: page, allowOwnerRecovery:page });
  if (!identity) return;
  if (request.query?._route === 'logout') {
    if (request.method !== 'POST') return response.status(405).json({ message: 'الطريقة غير مسموحة.' });
    if (isCrossOriginAdminRequest(request)) return response.status(403).json({ message: 'طلب غير مسموح.' });
    clearSession(response);
    return response.status(200).json({ ok: true });
  }
  if (dashboardJs) {
    if (!configured() || !authenticatedAdmin(request, identity)) {
      return response.status(401).setHeader('Cache-Control', 'private, no-store').setHeader('X-Content-Type-Options', 'nosniff').json({ message: 'جلسة غير صالحة.' });
    }
    const script = await readFile(resolve(process.cwd(), 'dist/admin-dashboard.js'), 'utf8');
    response.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    return response.status(200).send(request.method === 'HEAD' ? '' : script);
  }
  if (page) {
    const template = await readFile(resolve(process.cwd(), 'dist/admin.html'), 'utf8');
    const view = configured() && authenticatedAdmin(request, identity) ? 'dashboard' : 'login';
    const scriptTag = view === 'dashboard' ? `<script src="/api/admin/session?_route=dashboard-js&v=${await getDashboardVersion()}"></script>` : '';
    const html = template.replace('data-admin-view=""', `data-admin-view="${view}"`).replace('<!--admin-dashboard-script-->', () => scriptTag);
    return setHtmlSecurityHeaders(response,view==='dashboard').status(200).setHeader('Content-Type', 'text/html; charset=utf-8').send(html);
  }
  if (request.query?._route === 'not-found') return response.status(404).json({ message: 'Not Found' });
  if (request.method !== "GET") return response.status(405).json({ message: "الطريقة غير مسموحة." });
  if (!configured()) return response.status(503).json({ message: "Supabase غير مهيأ." });
  const session=authenticatedAdmin(request, identity);
  if(!session)return response.status(401).json({message:'جلسة غير صالحة.'});
  return response.status(200).setHeader('Cache-Control','private, no-store').json({email:session.email,expiresAt:session.expires_at});
}
