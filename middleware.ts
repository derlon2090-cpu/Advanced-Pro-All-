import { refPattern, referralCookie, sealReferral, readReferral } from './lib/ref-cookie.js';

export const config = { matcher: '/' };

export default async function middleware(request: Request) {
  const url = new URL(request.url);
  const code = url.searchParams.get('ref')?.toUpperCase();
  if (request.method !== 'GET' || url.hostname !== 'advpro.app' || !code || !refPattern.test(code)) return;
  const db = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const secret = process.env.DEVICE_BINDING_SECRET;
  if (!db || !key || !secret) return;
  const clicked = Date.now();
  try {
    const result = await fetch(db+'/rest/v1/orders?select=ref_code&payment_status=in.(paid,completed)&ref_code=eq.'+code+'&limit=1',{
      headers:{apikey:key,authorization:'Bearer '+key},cache:'no-store',signal:AbortSignal.timeout(2500)
    });
    if (!result.ok || !(await result.json()).length) return;
    const old = await readReferral(request.headers.get('cookie'),secret);
    const headers = new Headers({'Cache-Control':'private, no-store',Location:'https://advpro.app/?invited=1'});
    if (old?.code !== code) headers.set('Set-Cookie',referralCookie(await sealReferral(code,secret,clicked)));
    return new Response(null,{status:302,headers});
  } catch { return; }
}
