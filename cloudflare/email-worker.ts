import PostalMime from 'postal-mime';
import { classifyOtpMail, trustedSender } from '../lib/otp-mail.js';

interface Env {
  VERCEL_APP_URL: string;
  INBOUND_EMAIL_WEBHOOK_SECRET: string;
}

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const job = controller.cron === '59 20 * * *' ? 'daily-digest' : 'email-radar-heartbeat';
    const response = await fetch(`${env.VERCEL_APP_URL}/api/cron/${job}`, {
      headers: { 'x-inbound-secret': env.INBOUND_EMAIL_WEBHOOK_SECRET },
    });
    if (!response.ok) throw new Error(`${job} failed (${response.status})`);
  },
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    const from = String(message.from || '').toLowerCase();
    if (/@(?:[\w-]+\.)*crunchyroll\.com$/i.test(from)) {
      const received_at=new Date().toISOString();
      const mail=await PostalMime.parse(await new Response(message.raw).arrayBuffer());
      if (!trustedSender(from,mail.from?.address,message.headers.get('authentication-results'))) return;
      const parsed=classifyOtpMail(mail);
      if (parsed.kind==='ignored_other') return;
      const recipients=(mail.to||[]).map(x=>x.address?.toLowerCase()).filter(x=>x && x!=='inbound@advpro.app');
      const target_account_email=message.to.toLowerCase()==='inbound@advpro.app'
        ? (recipients.length===1 ? recipients[0] : null) : message.to.toLowerCase();
      if (!target_account_email || !mail.messageId) return;
      const response=await fetch(env.VERCEL_APP_URL+'/api/webhooks/inbound-email',{
        method:'POST',headers:{'content-type':'application/json','x-worker-secret':env.INBOUND_EMAIL_WEBHOOK_SECRET},
        body:JSON.stringify({...parsed,received_at,target_account_email,messageId:mail.messageId,from})
      });
      if (!response.ok) throw new Error('OTP delivery failed '+response.status);
      return;
    }
    const subject = String(message.headers.get('subject') || '').toLowerCase();
    const isAllowed = from.includes('google.com') || from.includes('crunchyroll.com') ||
      from.includes('openai.com') || subject.includes('crunchyroll') ||
      subject.includes('openai') || subject.includes('chatgpt') || subject.includes('gmail');
    if (!isAllowed) return;
    const raw = await new Response(message.raw).text();
    const secret = String(env.INBOUND_EMAIL_WEBHOOK_SECRET || '').trim();
    const response = await fetch(`${env.VERCEL_APP_URL}/api/webhooks/inbound-email`, {
      method: 'POST',
      headers: { 'content-type':'application/json', 'x-inbound-secret':secret },
      body: JSON.stringify({
        messageId: message.headers.get('message-id') || crypto.randomUUID(),
        to: message.to,
        xForwardedFor: message.headers.get('x-forwarded-for') || '',
        deliveredTo: message.headers.get('delivered-to') || '',
        from: message.from,
        subject: message.headers.get('subject') || '',
        textBody: raw.slice(0, 40000),
      }),
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Vercel rejected (${response.status}): ${errText}`);
    }
  },
};
