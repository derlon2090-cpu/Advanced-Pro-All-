import { safeEqualSecret } from '../lib/timing-safe.js';
import { proofFingerprints, dailyDigest, emailRadarHeartbeat, inventoryHealth, mailRetention, renewalReminders } from '../lib/cron-handlers.js';
import { autoRefreshSallaToken } from '../lib/salla-oauth.js';
import { acceptScheduledPoll, pollSallaOrders } from '../lib/salla-poll.js';

export default async function handler(request, response) {
  if (request.query?.job === 'proof-fingerprints') return proofFingerprints(request,response);
  if (request.query?.job === 'renewal-reminders') return renewalReminders(request, response);
  if (request.query?.job === 'mail-retention') return mailRetention(request, response);
  if (request.query?.job === 'daily-digest') return dailyDigest(request, response);
  if (request.query?.job === 'inventory-health') return inventoryHealth(request, response);
  if (request.query?.job === 'email-radar-heartbeat') return emailRadarHeartbeat(request, response);
  if (request.query?.job === 'salla-reconcile') {
    const vercel = Boolean(process.env.CRON_SECRET) && safeEqualSecret(request.headers.authorization, `Bearer ${process.env.CRON_SECRET}`);
    try {
      if (!vercel && !await acceptScheduledPoll(request)) return response.status(401).json({error:'Unauthorized'});
      const summary = await pollSallaOrders();
      return response.status(summary.failed ? 502 : 200).json({ checked:summary.checked, assigned:summary.assigned, failed:summary.failed });
    } catch {
      return response.status(502).json({ error:'Salla reconciliation unavailable' });
    }
  }
  if (request.query?.job === 'salla-token-refresh') {
    if (!process.env.CRON_SECRET || !safeEqualSecret(request.headers.authorization, `Bearer ${process.env.CRON_SECRET}`)) return response.status(401).setHeader('Cache-Control', 'no-store').json({ error:'Unauthorized' });
    try { return response.status(200).json({ ok:Boolean(await autoRefreshSallaToken()) }); }
    catch { console.error('salla_token_refresh_failed'); return response.status(502).json({ ok:false, error:'Token refresh unavailable' }); }
  }
  return response.status(404).json({ error: 'Unknown cron job' });
}
