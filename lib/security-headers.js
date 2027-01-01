export const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

export function setHtmlSecurityHeaders(response,seatUpdates=false) {
  const policy=seatUpdates?CONTENT_SECURITY_POLICY.replace("connect-src 'self';","connect-src 'self' wss://tfnhetjuteptcopgwtoj.supabase.co;"):CONTENT_SECURITY_POLICY;
  return response
    .setHeader('Content-Security-Policy', policy)
    .setHeader('X-Content-Type-Options', 'nosniff')
    .setHeader('X-Frame-Options', 'DENY')
    .setHeader('Referrer-Policy', 'no-referrer');
}
