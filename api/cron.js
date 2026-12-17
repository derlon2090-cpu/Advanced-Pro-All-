import { dailyDigest, emailRadarHeartbeat, inventoryHealth, mailRetention, renewalReminders } from '../lib/cron-handlers.js';
import { autoRefreshSallaToken, getSallaAccessToken, sallaConnectionStatus } from '../lib/salla-oauth.js';
import { syncLateSallaOrders } from '../lib/salla-late-orders.js';

export default async function handler(request, response) {
  if (request.query?.job === 'renewal-reminders') return renewalReminders(request, response);
  if (request.query?.job === 'mail-retention') return mailRetention(request, response);
  if (request.query?.job === 'daily-digest') return dailyDigest(request, response);
  if (request.query?.job === 'inventory-health') return inventoryHealth(request, response);
  if (request.query?.job === 'email-radar-heartbeat') return emailRadarHeartbeat(request, response);
  if (request.query?.job === 'salla-reconcile') {
    if (!process.env.CRON_SECRET || request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return response.status(401).json({ error:'Unauthorized' });
    try {
      const connection = await sallaConnectionStatus();
      const accessToken = await getSallaAccessToken();
      const merchantId = connection.merchantId || process.env.SALLA_MERCHANT_ID;
      const summary = await syncLateSallaOrders({ accessToken, merchantId });
      return response.status(summary.failed ? 502 : 200).json({ checked:summary.checked, assigned:summary.assigned, failed:summary.failed });
    } catch {
      console.error('Salla scheduled reconciliation failed');
      return response.status(502).json({ error:'Salla reconciliation unavailable' });
    }
  }
  if (request.query?.job === 'salla-token-refresh') {
    if (!process.env.CRON_SECRET || request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return response.status(401).json({ error:'Unauthorized' });
    try { return response.status(200).json({ ok:Boolean(await autoRefreshSallaToken()) }); }
    catch (error) { return response.status(502).json({ ok:false, error:String(error.message || error).slice(0,200) }); }
  }
  return response.status(404).json({ error: 'Unknown cron job' });
}
