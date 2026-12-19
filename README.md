# Crunchyroll Code Hub

## Supabase Auth for the admin area

The admin form calls a server-side login endpoint. It exchanges the email and password with Supabase Auth, stores only the returned access token in a `HttpOnly`, `Secure`, `SameSite=Strict` cookie, and checks the user again before restoring the admin session.

Configure these runtime secrets in Site settings; never put them in source code:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `ADMIN_EMAILS` — comma-separated approved admin email addresses.
- `ADMIN_ADDITIONAL_EMAILS` — optional comma-separated admins with identical permissions and device checks. Requires `ADMIN_EMAILS` to remain configured.

The service-role key is not used for sign-in and must never be exposed to the browser.

### Admin login protection

Apply `033_admin_permanent_ban.sql` to the production Supabase database before deploying the matching Vercel build. It uses the existing `audit_logs` and `admin_notifications` tables. Set `ADMIN_BROWSER_SECRET` to a stable random secret in Vercel, or keep the service-role key stable if using it for the browser identifier.

After three consecutive failed attempts linked to the same IP or signed browser cookie, the admin portal blocks both identifiers from the triggering request. The bell and the الأمن والنزاعات tab display the incident. An authenticated admin on an unblocked connection can lift it from that tab. If every admin connection is affected, a Supabase project owner can lift the incident from the SQL editor by calling `public.unban_admin_login` with the incident UUID and the operator's identity.

## Email security and device-transfer review

Migration `003_device_transfer_security.sql` adds server-only metadata for a
single-device continuity signal and a one-time, admin-reviewed transfer
request. It intentionally excludes screenshots, raw email bodies, passwords,
OTP values, approval links, third-party session tokens, and remote device
controls.

The inbound-email webhook classifies password or email-change notices as
`critical_blocked`. Webhook responses never expose message bodies or codes to
customers. Use the provider's official account settings for any sign-out,
password change, or device management action.

## Operations

### Order warranty portal

Apply Supabase migration `009_order_warranty_acknowledgment.sql` before deploying the matching application version. Configure `PUBLIC_CRUNCHYROLL_PORTAL_URL` for the separate Crunchyroll login portal and `PUBLIC_SUPPORT_WHATSAPP` as the international WhatsApp number without a leading `+`.

Apply migration `010_renewal_offer.sql` to configure a product-specific Salla renewal URL and optional discount code from the Products tab. Configure `PUBLIC_SALLA_REVIEW_URL` with the store's rating page; customers who request help are routed to `PUBLIC_SUPPORT_WHATSAPP` instead.

The public tracking API exposes only order, warranty, and acknowledgment status. It never returns stored IP, user-agent, account credentials, OTPs, or approval links.

Migration `011_fair_device_confidence.sql` adds confidence-based device continuity and one free self-service transfer. The browser hashes individual physical signals before transmission; the server stores neither raw GPU/canvas/audio values nor raw IP. It retains only the coarse city label supplied by the hosting edge for the authenticated audit report. Set a dedicated `DEVICE_DNA_SECRET` in production when possible; the server falls back to the existing `ENCRYPTION_KEY`. Browser-only fingerprinting is a continuity signal, not proof of a physical person, so enforcement requires a low physical match score or a concurrent different-city event.

Migration `012_dispute_integrity_audit.sql` adds metadata-only account-integrity events and an admin dispute report. Password/email/logout alerts mark the shared account for rotation or review. A recent verified portal visit is shown only as a review candidate; it is never presented as proof that a specific customer changed an external account. Reports omit passwords, OTPs, raw mail, IP addresses, and raw city names.

Migration `013_device_challenge_and_admin_reset.sql` adds single-use, 60-second device challenges, changes automatic suspension to two confirmed device mismatches, and provides the authenticated admin device-reset operation. Apply it before deploying this version; older schemas cannot complete device verification after this release.

Migration `004_operational_capacity.sql` adds a server-only slot limit per
service account and an `access_reviewed_at` timestamp. Calculate occupied
seats from active `account_assignments`; do not infer account sharing from
email contents. The client renewal action uses a WhatsApp compose link with an
order number only—configure the support destination in your storefront before
using it in production.

## High-load controls

Run `005_high_load_indexes.sql` after the earlier migrations. It adds lookup
and receipt indexes plus a durable `webhook_receipts` idempotency table. The
Worker applies a bounded per-isolate rate limit (20 public lookups/minute and
60 authenticated email webhook calls/minute) and in-isolate five-minute email
deduplication. For globally consistent rate limiting or deduplication across
all Worker isolates, connect a durable store such as a Supabase RPC backed by
`webhook_receipts`, Cloudflare KV, or a Durable Object.

Lookup responses contain order- and phone-derived data, so they use private
short-lived caching rather than shared `public` caching. This avoids exposing
customer results through a shared edge cache.

## Location trust

The customer portal uses the country of the connection reported by Vercel. It is an estimate from the network address. The country inferred from the Salla phone is shown as a separate comparison and never supplies the country for an authorization decision.

For domains proxied through Cloudflare, `cloudflare/wrangler.portal-network.toml` defines the Worker for public portal APIs. The Worker replaces incoming proof headers and signs the country and client IP Cloudflare observed. Production signing uses the Ed25519 private key in Cloudflare's `PORTAL_NETWORK_SIGNING_KEY` secret and the pinned public key in `lib/portal-network-public-key.js`. Older deployments can use the existing shared-secret names for HMAC proofs. The read-only `/api/public/network-status` responds with 204 only when Vercel validates a fresh proof containing both a country and a client IP. It returns no visitor data. After the Worker routes are verified, the official portal domains require signed location proof in Vercel production by default. Set `CRUNCHYROLL_GEO_PROXY_REQUIRED=false` only during an edge rollback or a staged migration. A missing required proof or an invalid presented proof prevents location-sensitive actions. Country-only IP estimates do not generally detect VPNs.

A new or transferred Crunchyroll device requires an available connection country. The credential vault, approval, and reset require the stored order country. A message must also match the selected device and have a known matching country before it can supply a code or approval link. Previously registered orders with missing location need an authorized support review.

## Portal builds

Edit the current portal templates under `ui/`. Run `npm run build` to generate the Vercel documents in `public/` and the protected administration document in `dist/admin.html`.

The Sites Worker in `worker/index.js` redirects portal links to the official hosts. It also handles its existing email webhook route.

Pass these argument arrays as `commands`:

```json
[
  ["node", "scripts/build.mjs"],
  ["node", "scripts/validate-artifact.mjs"]
]
```

The deterministic build produces:

```text
dist/
├── .openai/
│   └── hosting.json
└── server/
    └── index.js
```

`dist/server/index.js` is an ES module with a default export containing `fetch(request, env, ctx)`. Edit `worker/index.js`, not the generated file under `dist/`.
## Customer hub and loyalty

The customer hub runs at `/my` and at the root of `my.advpro.app` when the domain is assigned to the Vercel project. Apply `20261129220000_product_loyalty_points.sql` before deploying the matching application. This timestamped migration follows the existing order lifecycle migration.

The hub recognizes historical orders for sign-in and viewing. Purchase points start with orders ingested or entered after the migration. Admins can select a product for manual orders or use the 50-point default for unmapped products. The three default rewards are 250 points for SAR 10, 500 for SAR 25, and 1,000 for SAR 60. Apply `20261129224500_loyalty_membership_referrals.sql` before deploying the membership upgrade. Completed paid orders count toward membership, including historical orders. New orders earn the higher rate starting with order three (+15%) and six (+25%). The first confirmed paid order from each referred phone earns the referrer 50 points by default, reversed if the order is cancelled or refunded.

Apply `20261203000000_crunchyroll_profiles.sql` before deploying the Crunchyroll profile feature. It stores four numbered profiles per account, backfills active assignments, and assigns a stable profile number to each new seat. New accounts receive four distinct random PINs. In the administration portal, select the account and reveal its PINs, then set the same values on profiles `1` through `4` inside Crunchyroll before assigning customers. The application cannot change Crunchyroll profile settings itself.

Apply `20261203020000_admin_activate_with_account.sql` after the profile migration before deploying the admin activation flow. Activation now requires an administrator to select a healthy inventory account with a free seat; the database claims that seat and activates the order in one transaction. If the migration is missing, the API returns a specific database update message to the administrator.

Apply `20261203030000_admin_pgcrypto_search_path.sql` as well. Supabase may install `pgcrypto` outside `public`, while the order functions pin their `search_path`; this migration locates the extension schema and makes token generation available to activation, lifecycle actions, and automatic assignment. It also reloads the PostgREST schema cache.

### Encrypted profile PINs and ChatGPT TOTP rollout

The dated security migrations below use unique versions after the existing Crunchyroll migrations on `main`. Their constraints and function definitions are safe to apply when the same SQL was previously run manually under its earlier filename.

Apply `20261204050000_secrets_views_and_shared_limits.sql` after the earlier security migrations and before deploying the matching application. It restricts admin views and public `SECURITY DEFINER` functions, adds the shared rate limiter, removes the old Base32-only TOTP constraint, and adds an encrypted-only constraint as `NOT VALID` so existing rows can be migrated. Use the exact `CREDENTIALS_ENCRYPTION_KEY` configured for the production Vercel deployment; do not generate a replacement key. Keep account writes paused between the SQL migration and the data migration, because an existing plaintext TOTP row will fail the new constraint on update.

Run the data migration from a trusted machine with `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and that production encryption key in the local environment. The first command only reports counts; the second encrypts existing values and is safe to repeat:

```sh
node --env-file=.env.local scripts/migrate-credential-secrets.mjs
node --env-file=.env.local scripts/migrate-credential-secrets.mjs --apply
```

The migration encrypts existing profile PINs without changing their values, keeping currently configured Crunchyroll accounts usable. Its `legacy_pin_accounts` count identifies accounts still using the old shared PIN set. Rotate each of those accounts in Crunchyroll and save the matching account-specific PINs before considering the old values retired. New accounts use independent random PINs.

Apply `20261204060000_permanent_stream_device.sql` and `20261204070000_encrypted_profile_pins.sql` before deploying the matching API. The first marks prior screen selections as permanent and rejects updates that clear or change a selected screen. The admin reset action and customer screen swap route now reject requests; a new ten-minute approval window can only be used with the selected device category. The second rejects future plaintext PIN writes. After the data migration reports zero plaintext PINs, run `alter table public.email_accounts validate constraint email_accounts_crunchyroll_pins_encrypted;` in SQL Editor. Run `scripts/production-security-audit.sql` there too; its first five result sets should be empty.

Apply `20261204080000_crunchyroll_same_device_reset.sql` after the permanent stream device migration and before deploying the matching API. It allows one customer self-reset to reopen a ten-minute approval window for the same permanently selected screen. The protected RPC checks the browser binding, last four phone digits, registered country against the trusted edge country, active healthy account, and one-reset limit in one transaction. It does not change the stream device binding. If the registered or edge country is unavailable, reset fails closed. The public API rate limits reset attempts and never accepts a client-supplied country.

Apply `20261204090000_crunchyroll_verified_same_device_reset.sql` after that migration. A customer can use the one-time session reset only after the first matching Crunchyroll login message has stored the approved screen name and fingerprint. The reset preserves both values; the next approval message must match the stored fingerprint. The UI shows the reset action after that first match and the initial approval window is consumed.

Apply `20261212000000_crunchyroll_windows_app_seat.sql` before deploying the expanded device choices. It adds Windows, Linux, ChromeOS, and other app devices as streaming seat categories while preserving the permanent seat lock and exact approval-message check. Browser approval messages remain blocked. Existing selected seats remain unchanged.

Public forms use a silent honeypot and database-backed rate limits. Order details never bind a device until the customer verifies the registered phone digits when opening the vault.

After the script reports no remaining updates on a second dry run, verify the production counts and validate the TOTP constraint in SQL Editor, then deploy the application:

```sql
select count(*) filter (where totp_secret is not null and totp_secret not like 'enc:v2:%') as plaintext_totp
from public.email_accounts;
select count(*) as plaintext_profile_pins
from public.email_accounts ea
cross join lateral jsonb_array_elements(ea.crunchyroll_profiles) profile
where ea.service_type = 'crunchyroll' and jsonb_typeof(profile->'pin') <> 'object';
alter table public.email_accounts validate constraint email_accounts_totp_secret_encrypted;
```

Configure `SALLA_WEBHOOK_SECRET` with the merchant app's signature secret. Subscribe `https://advpro.app/api/webhooks/salla` to `order.created`, `order.updated`, `order.status.updated`, `order.payment.updated`, `order.shipping.address.updated`, `order.cancelled`, and `order.refunded`. Apply the Salla order intake migration to Supabase. The webhook saves incoming orders before fulfillment, and the daily reconciliation job uses `orders.read` and `CRON_SECRET` to recover recent missed orders.

Set `SALLA_ACCESS_TOKEN` with coupon read/write, product read/write, and customer read access for the existing loyalty tools. Customer read access lets the portal match a manual-order customer's mobile to their existing Salla account. Configure the actual storefront URL in the admin settings. Product descriptions sync on save or from the bulk sync button. Paste the admin's Custom JS snippet into the Salla storefront to display points on listing cards as well.

## Salla OAuth and the central inbound inbox

Apply `038_inbound_email_webhooks.sql` before deploying this version. Configure `SALLA_CLIENT_ID`, `SALLA_CLIENT_SECRET`, `SALLA_REDIRECT_URI=https://advpro.app/api/salla/callback`, and a stable random `SALLA_OAUTH_STATE`. The callback encrypts the access and single-use refresh tokens with `ENCRYPTION_KEY`; the daily protected cron refreshes them within 48 hours of expiry. `SALLA_ACCESS_TOKEN` remains an optional emergency override.

For Cloudflare Email Routing, set `VERCEL_APP_URL=https://advpro.app` and the same random `INBOUND_EMAIL_WEBHOOK_SECRET` in Cloudflare and Vercel. The Worker posts to `/api/webhooks/inbound-email` with `x-inbound-secret`. The legacy `INBOUND_EMAIL_SECRET` name is still accepted during rollout. Verification codes and Gmail forwarding links are encrypted at rest and expire after 24 hours.

### عرض نقاط سلة في صفحة المنتج
يمنح النظام خمس نقاط لكل قطعة في الطلبات الجديدة بعد تطبيق ترحيل 20261219170000، دون زيادة العضوية. لا تتغير أرصدة الطلبات السابقة. تحسب الشارة النقاط من الكمية بصرف النظر عن سعر الباقة. تتقدم قيمة pointsPerItem على إعدادات السعر القديمة.

تُبنى الشارة من ui إلى public مع نسخة احتياطية من إعدادات العرض العامة تُستخدم عند تعذر جلب الإعدادات خلال ثانيتين. أعد النشر بعد تغيير إعدادات النقاط. في الصفحات ذات شريط الشراء الثابت تظهر الشارة قبل الوصف تحت السعر الرئيسي، وتعود تلقائيًا إذا أعاد الثيم بناء النموذج. اضبط SALLA_STORE_ORIGIN على أصل المتجر الفعلي. ضع الكود التالي في App Snippets في Body واحفظه ثم انشر تحديثات التطبيق الخاص. تجنب تشغيل شارة وصف المنتج القديمة معه.

```js
(function(){
  if(document.getElementById('advpro-points-loader'))return;
  var script=document.createElement('script');
  script.id='advpro-points-loader';
  script.src='https://advpro.app/salla-points-widget.js';
  document.body.appendChild(script);
})();
```

### قائمة حساب سلة

يحمّل المقطع نفسه ملف `/lib/salla-account-menu.js` على advanced-pro.com. يضيف رابط «نقاط الولاء» إلى قائمة العميل عند ظهورها، ويعيد إضافته إذا أعاد الثيم إنشاء القائمة. لا يلزم تعديل القالب أو إنشاء مقطع ثانٍ.

يفتح الرابط بوابة my.advpro.app في تبويب جديد. بعد تسجيل الدخول تتحقق البوابة من وجود طلب مدفوع غير ملغى يربط جوال الجلسة بمعرّف عميل سلة. تتبادل النافذتان معرّف الحساب والرصيد فقط عبر postMessage مع فحص مصدر النافذة والنطاق. يبقى الرصيد في ذاكرة صفحة المتجر المفتوحة لمدة خمس دقائق كحد أقصى. عند غياب المطابقة أو منع فتح التبويب يظل الرابط متاحًا دون رقم الرصيد.
