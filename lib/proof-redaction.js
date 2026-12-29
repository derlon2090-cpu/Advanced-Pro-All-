const sensitive=/^(?:totp_secret|imap_app_password_enc|hmac_key|hmac_secret|device_binding_secret|lookup_ticket_secret|proof_p12_base64|proof_p12_password|session_proof_hash)$/i;
export function redact(value) {
  const secrets=['DEVICE_BINDING_SECRET','DEVICE_DNA_SECRET','LOOKUP_TICKET_SECRET','INBOUND_EMAIL_SECRET','CRON_SECRET','SUPABASE_SERVICE_ROLE_KEY','PROOF_P12_PASSWORD','DEEPSEEK_API_KEY']
    .map(k=>process.env[k]).filter(v=>v?.length>=12);
  function visit(v) {
    if(Array.isArray(v))return v.map(visit);
    if(v&&typeof v==='object'&&Object.getPrototypeOf(v)===Object.prototype)
      return Object.fromEntries(Object.entries(v).filter(([key])=>!sensitive.test(key)).map(([key,data])=>[key,visit(data)]));
    if(typeof v==='string'&&secrets.some(s=>v.includes(s)))return '[redacted]';
    return v;
  }
  return visit(value);
}
export function protectJson(response) {
  response.setHeader('Cache-Control','private, no-store');
  const send=response.json;
  if(send)response.json=function(data){return send.call(this,redact(data))};
}
