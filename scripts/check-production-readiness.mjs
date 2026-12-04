// Read-only Supabase REST checks. Prints aggregate status, never account data.
const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error('Supabase URL and service role key are required');
const headers = { apikey:key, authorization:`Bearer ${key}` };
const objects = {
  first_claim:'orders?select=device_permanently_locked&limit=0',
  same_device_reset:'orders?select=tv_reset_count&limit=0',
  recaptcha_claims:'recaptcha_token_claims?select=token_hash&limit=0',
  shared_limits:'public_rate_limit_buckets?select=scope&limit=0',
  chatgpt_windows:'chatgpt_verification_windows?select=order_id&limit=0',
};
for (const [name, path] of Object.entries(objects)) {
  try {
    const result = await fetch(`${url}/rest/v1/${path}`, { headers, signal:AbortSignal.timeout(8000) });
    console.log(`${name}: ${result.ok ? 'present' : `unavailable (${result.status})`}`);
  } catch { console.log(`${name}: network error`); }
}
let offset = 0, accounts = 0, plaintextTotp = 0, plaintextPins = 0, legacyPinAccounts = 0;
const legacy = ['1723','4321','9827','3957'];
for (;;) {
  const path = `email_accounts?select=service_type,totp_secret,crunchyroll_profiles&order=id.asc&limit=200&offset=${offset}`;
  const result = await fetch(`${url}/rest/v1/${path}`, { headers, signal:AbortSignal.timeout(12000) });
  if (!result.ok) throw new Error(`Account aggregate check failed (${result.status})`);
  const rows = await result.json();
  for (const row of rows) {
    accounts++;
    if (row.totp_secret && !row.totp_secret.startsWith('enc:v2:')) plaintextTotp++;
    if (row.service_type !== 'crunchyroll') continue;
    const profiles = Array.isArray(row.crunchyroll_profiles) ? row.crunchyroll_profiles : [];
    plaintextPins += profiles.filter(profile => typeof profile?.pin === 'string').length;
    if (profiles.length === 4 && profiles.every((profile, i) => profile?.pin === legacy[i])) legacyPinAccounts++;
  }
  if (rows.length < 200) break;
  offset += 200;
}
console.log(JSON.stringify({ accounts, plaintextTotp, plaintextPins, legacyPinAccounts }));

const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
if (anon) {
  for (const table of ['customers','email_accounts','audit_logs','admin_capacity_radar','admin_password_rotation_queue']) {
    try {
      const result = await fetch(`${url}/rest/v1/${table}?select=*&limit=1`, {
        headers:{ apikey:anon, authorization:`Bearer ${anon}` }, signal:AbortSignal.timeout(8000),
      });
      console.log(`anon_${table}: ${result.status}${result.ok ? ' (readable)' : ''}`);
    } catch { console.log(`anon_${table}: network error`); }
  }
}
