import PostalMime from 'postal-mime';
import { classifyOtpMail, trustedSender } from '../lib/otp-mail.js';

interface Env {
  VERCEL_APP_URL: string;
  INBOUND_EMAIL_WEBHOOK_SECRET: string;
}
const addresses = (value: string) => String(value || '').match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
const candidates = (message: ForwardableEmailMessage, mail: any) => {
  const ordered = ['x-original-to','original-recipient','delivered-to','x-forwarded-for','to','cc','x-forwarded-to']
    .flatMap(name => addresses(message.headers.get(name) || ''))
    .concat((mail.to || []).map((item: any) => item.address || ''), (mail.cc || []).map((item: any) => item.address || ''), addresses(message.to));
  const unique = [...new Set(ordered.map((value: string) => value.toLowerCase()))];
  return unique.some(value => value !== 'inbound@advpro.app') ? unique.filter(value => value !== 'inbound@advpro.app') : unique;
};
const forwarded = (message: ForwardableEmailMessage) => ['x-forwarded-for','x-forwarded-to','delivered-to','auto-submitted','resent-from']
  .some(name => Boolean(message.headers.get(name)));

export default {
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const job = controller.cron === '59 20 * * *' ? 'daily-digest' : 'email-radar-heartbeat';
    const response = await fetch(`${env.VERCEL_APP_URL}/api/cron/${job}`, {
      headers: { 'x-inbound-secret': env.INBOUND_EMAIL_WEBHOOK_SECRET },
    });
    if (!response.ok) throw new Error(`${job} failed (${response.status})`);
  },
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    const from = String(message.headers.get('from') || message.from || '').toLowerCase();
    const raw = await new Response(message.raw).arrayBuffer();
    const mail = await PostalMime.parse(raw).catch(() => {
      throw new Error('inbound_parse_failed');
    });
    const targets = candidates(message, mail);
    if (/@(?:[\w-]+\.)*crunchyroll\.com\b/i.test(mail.from?.address || '')) {
      const received_at=new Date().toISOString();
      if (!trustedSender(message.from,mail.from?.address,message.headers.get('authentication-results'),forwarded(message))) {
        console.info('inbound_policy_rejected');
        return;
      }
      const parsed=classifyOtpMail(mail);
      const response=await fetch(env.VERCEL_APP_URL+'/api/webhooks/inbound-email',{
        method:'POST',headers:{'content-type':'application/json','x-worker-secret':env.INBOUND_EMAIL_WEBHOOK_SECRET},
        body:JSON.stringify({...parsed,received_at,target_account_email:targets[0] || null,target_account_emails:targets,
          messageId:mail.messageId || message.headers.get('message-id') || crypto.randomUUID(),from:mail.from?.address || from})
      });
      console.info('inbound_webhook_response', {status:response.status});
      if (!response.ok) throw new Error('inbound_webhook_failed '+response.status);
      return;
    }
    const sender = String(mail.from?.address || from).toLowerCase();
    const domain = sender.split('@').pop() || '';
    const isAllowed = ['google.com','openai.com','chatgpt.com'].some(root=>domain===root || domain.endsWith('.'+root));
    if (!isAllowed) {
      console.info('inbound_policy_rejected');
      return;
    }
    const secret = String(env.INBOUND_EMAIL_WEBHOOK_SECRET || '').trim();
    const response = await fetch(`${env.VERCEL_APP_URL}/api/webhooks/inbound-email`, {
      method: 'POST',
      headers: { 'content-type':'application/json', 'x-inbound-secret':secret },
      body: JSON.stringify({
        messageId: mail.messageId || message.headers.get('message-id') || crypto.randomUUID(),
        to: message.to,
        xOriginalTo: message.headers.get('x-original-to') || '',
        originalRecipient: message.headers.get('original-recipient') || '',
        xForwardedFor: message.headers.get('x-forwarded-for') || '',
        deliveredTo: message.headers.get('delivered-to') || '',
        cc: message.headers.get('cc') || '',
        from: sender,
        subject: mail.subject || message.headers.get('subject') || '',
        textBody: [mail.text || '', mail.html || ''].join('\n').slice(0, 80000),
      }),
    });
    console.info('inbound_webhook_response', {status:response.status});
    if (!response.ok) throw new Error('inbound_webhook_failed '+response.status);
  },
};
