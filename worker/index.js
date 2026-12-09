const portalHosts = {
  '/crunchyroll': 'anime.advpro.app',
  '/chatgpt': 'gpt.advpro.app',
  '/compensate': 'warranty.advpro.app',
  '/my': 'my.advpro.app',
  '/loyalty': 'my.advpro.app',
  '/admin': 'waleed.advpro.app',
};

const noStore = { 'cache-control': 'no-store' };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/api/webhooks/email' && request.method === 'POST') return inboundEmail(request, env);
    if (path === '/api/public/lookup' || path.startsWith('/api/admin/')) {
      return Response.json({ message: 'استخدم البوابة الرسمية للتحقق الآمن.' }, { status: 503, headers: noStore });
    }
    if (path.startsWith('/api/') || !['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 404, headers: noStore });
    }
    const prefix = '/' + path.split('/')[1];
    const host = Object.hasOwn(portalHosts, prefix) ? portalHosts[prefix] : 'advpro.app';
    const target = new URL('https://' + host);
    target.pathname = host === 'advpro.app' ? path : (path.slice(prefix.length) || '/');
    target.search = url.search;
    if (target.origin === url.origin && target.pathname === path) {
      return new Response(null, { status: 503, headers: noStore });
    }
    return new Response(null, { status: 307, headers: { ...noStore, location: target.href } });
  },
};

const rateBuckets=new Map(),deliveryIds=new Map(),clientIp=r=>(r.headers.get("cf-connecting-ip")||r.headers.get("x-forwarded-for")||"unknown").split(",")[0].trim();
function rateLimit(r,scope,limit,windowMs=60000){const now=Date.now(),key=scope+":"+clientIp(r),current=rateBuckets.get(key)||[];const recent=current.filter(t=>now-t<windowMs);if(recent.length>=limit){rateBuckets.set(key,recent);return false}recent.push(now);rateBuckets.set(key,recent);if(rateBuckets.size>5000)for(const[k,v]of rateBuckets)if(!v.length||now-v[v.length-1]>windowMs)rateBuckets.delete(k);return true}
async function inboundEmail(r,e){const secret=e.INBOUND_EMAIL_SECRET||e.EMAIL_WEBHOOK_SECRET;if(!secret||r.headers.get("authorization")!=="Bearer "+secret)return Response.json({error:"Unauthorized"},{status:401});if(!rateLimit(r,"email-webhook",60))return Response.json({error:"Rate limited"},{status:429,headers:{"retry-after":"60"}});const {messageId,to,from,subject,textBody}=await r.json().catch(()=>({}));if(!messageId||!to||!from)return Response.json({error:"Missing email envelope"},{status:400});const now=Date.now();for(const[k,t]of deliveryIds)if(now-t>300000)deliveryIds.delete(k);if(deliveryIds.has(messageId))return Response.json({accepted:true,duplicate:true,messageId},{status:200});deliveryIds.set(messageId,now);const s=(String(subject||"")+"\n"+String(textBody||"")).slice(0,4000).toLowerCase(),blocked=/password|reset|forgot|change email|email changed|كلمة المرور|إعادة تعيين|تغيير البريد/.test(s),category=blocked?"critical_blocked":/new (login|device)|login verification|verify|sign-in|تأكيد دخول|جهاز جديد/.test(s)?"login_notification":"unmatched";return Response.json({accepted:true,messageId,serviceType:/crunchyroll/.test(s)?"crunchyroll":/chatgpt|openai/.test(s)?"chatgpt":"general_subscription",category,customerVisible:false,bodyInspectedChars:Math.min(String(textBody||"").length,4000)},{status:202})}
