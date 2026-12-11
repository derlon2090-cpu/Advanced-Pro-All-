import { dailyDigest, emailRadarHeartbeat, inventoryHealth, mailRetention, renewalReminders } from '../lib/cron-handlers.js';
import { autoRefreshSallaToken } from '../lib/salla-oauth.js';

export default async function handler(request, response) {
  if (request.query?.job === 'renewal-reminders') return renewalReminders(request, response);
  if (request.query?.job === 'mail-retention') return mailRetention(request, response);
  if (request.query?.job === 'daily-digest') return dailyDigest(request, response);
  if (request.query?.job === 'inventory-health') return inventoryHealth(request, response);
  if (request.query?.job === 'email-radar-heartbeat') return emailRadarHeartbeat(request, response);
  if (request.query?.job === 'salla-token-refresh') {
    if (!process.env.CRON_SECRET || request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return response.status(401).json({ error:'Unauthorized' });
    try { return response.status(200).json({ ok:Boolean(await autoRefreshSallaToken()) }); }
    catch (error) { return response.status(502).json({ ok:false, error:String(error.message || error).slice(0,200) }); }
  }
  return response.status(404).json({ error: 'Unknown cron job' });
}
