import { decryptSensitivePayload, encryptSensitivePayload } from './account-credentials.js';
import { upstreamError } from './lookup-diagnostics.js';

const tokenEndpoint = 'https://accounts.salla.sa/oauth2/token';
const databaseUrl = () => process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = () => process.env.SUPABASE_SERVICE_ROLE_KEY;
const headers = extra => ({ apikey: serviceKey(), authorization: `Bearer ${serviceKey()}`, 'content-type': 'application/json', ...(extra || {}) });

const db = (path, options = {}) => fetch(`${databaseUrl()}/rest/v1/${path}`, {
  ...options,
  headers: headers(options.headers),
});

function expiryDate(token, fallbackSeconds) {
  const value = Number(token.expires_in ?? token.expires);
  const milliseconds = Number.isFinite(value) && value > 1_000_000_000
    ? value * 1000
    : Date.now() + (Number.isFinite(value) && value > 0 ? value : fallbackSeconds) * 1000;
  return new Date(milliseconds).toISOString();
}

async function tokenRequest(fields, signal) {
  if (!process.env.SALLA_CLIENT_ID || !process.env.SALLA_CLIENT_SECRET) {
    throw new Error('Salla OAuth client is not configured');
  }
  const body = new URLSearchParams({
    client_id: process.env.SALLA_CLIENT_ID,
    client_secret: process.env.SALLA_CLIENT_SECRET,
    ...fields,
  });
  const response = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: signal || AbortSignal.timeout(10_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    const error = new Error(String(payload.error_description || payload.message || `Salla OAuth rejected (${response.status})`).slice(0, 300));
    error.status = response.status;
    error.code = payload.error;
    throw error;
  }
  return payload;
}

async function merchantInfo(accessToken) {
  const response = await fetch('https://accounts.salla.sa/oauth2/user/info', {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) return {};
  return (await response.json().catch(() => ({}))).data || {};
}

export async function saveSallaTokens(token, merchant = {}) {
  if (!databaseUrl() || !serviceKey()) throw new Error('Database is not configured');
  const accessExpiresAt = expiryDate(token, 14 * 86400);
  const refreshExpiresAt = new Date(Date.now() + 30 * 86400_000).toISOString();
  const encryptedTokens = encryptSensitivePayload({
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    token_type: token.token_type || 'Bearer',
    scope: token.scope || null,
  });
  const record = {
    singleton: true,
    merchant_id: String(merchant.merchant?.id || merchant.id || process.env.SALLA_MERCHANT_ID || '') || null,
    merchant_name: merchant.merchant?.name || merchant.name || null,
    encrypted_tokens: encryptedTokens,
    access_expires_at: accessExpiresAt,
    refresh_expires_at: refreshExpiresAt,
    refresh_lock_until: null,
    status: 'connected',
    last_error: null,
    updated_at: new Date().toISOString(),
  };
  const saved = await db('salla_oauth_credentials?on_conflict=singleton', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify(record),
  });
  if (!saved.ok) throw await upstreamError(saved);
  return { accessExpiresAt, refreshExpiresAt, merchantId: record.merchant_id };
}

export async function exchangeSallaAuthorizationCode(code, redirectUri) {
  const token = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  const merchant = await merchantInfo(token.access_token);
  if (!merchant.merchant?.id && !process.env.SALLA_MERCHANT_ID) throw new Error('Missing Salla merchant');
  if (merchant.merchant?.id && process.env.SALLA_MERCHANT_ID && String(merchant.merchant.id) !== process.env.SALLA_MERCHANT_ID) throw new Error('Salla merchant mismatch');
  return saveSallaTokens(token, merchant);
}

async function credentialRow(signal) {
  if (!databaseUrl() || !serviceKey()) return null;
  const response = await db('salla_oauth_credentials?select=*&singleton=eq.true&limit=1', {signal});
  if (!response.ok && signal) throw await upstreamError(response);
  return response.ok ? (await response.json())[0] || null : null;
}

function reviewScope(scope) {
  const scopes = String(scope || '').split(/[\s,]+/);
  if (scopes.includes('reviews.read_write')) return 'write';
  if (scopes.includes('reviews.read')) return 'read';
  return 'unknown';
}

export async function autoRefreshSallaToken({ force = false, context } = {}) {
  if (!force && process.env.SALLA_ACCESS_TOKEN) return process.env.SALLA_ACCESS_TOKEN;
  const current = await credentialRow(context?.signal);
  if (context) {
    context.merchantId = current?.merchant_id;
    context.reason = current ? 'TOKEN_DECRYPT_FAILED' : 'TOKEN_ROW_MISSING';
  }
  if (!current) return process.env.SALLA_ACCESS_TOKEN || null;
  const tokens = decryptSensitivePayload(current.encrypted_tokens);
  if (!tokens?.access_token) return process.env.SALLA_ACCESS_TOKEN || null;
  if (context) context.reviewScope = reviewScope(tokens.scope);
  const expires = Date.parse(current.access_expires_at || 0);
  if (!force && expires - Date.now() > 48 * 60 * 60_000) return tokens.access_token;
  if (context) {
    context.step = 'salla_token_refresh';
    context.reason = 'REFRESH_TOKEN_MISSING';
  }
  if (!tokens.refresh_token) {
    if (expires > Date.now()) return tokens.access_token;
    throw new Error('Salla refresh token is missing');
  }
  if (context) context.reason = 'REFRESH_LOCK_FAILED';
  const claimed = await db('rpc/claim_salla_oauth_refresh', { signal:context?.signal, method: 'POST', body: JSON.stringify({ p_lock_seconds: 45 }) });
  if (context && !claimed.ok && !(expires > Date.now())) throw await upstreamError(claimed);
  const row = claimed.ok ? (await claimed.json())?.[0] : null;
  if (!row) {
    if (expires > Date.now()) return tokens.access_token;
    if (context) context.reason = 'REFRESH_IN_PROGRESS';
    throw new Error('Salla token refresh is already running');
  }
  const claimedTokens = decryptSensitivePayload(row.encrypted_tokens);
  try {
    if (context) context.reason = 'REFRESH_REQUEST_FAILED';
    const refreshed = await tokenRequest({ grant_type: 'refresh_token', refresh_token: claimedTokens.refresh_token }, context?.signal);
    if (context) context.reason = 'REFRESH_SAVE_FAILED';
    await saveSallaTokens(refreshed, { merchant: { id: row.merchant_id, name: row.merchant_name } });
    if (context) context.reviewScope = reviewScope(refreshed.scope);
    return refreshed.access_token;
  } catch (error) {
    await db('salla_oauth_credentials?singleton=eq.true', {
      method: 'PATCH',
      body: JSON.stringify({ status: 'error', last_error: String(error.message || error).slice(0, 300), refresh_lock_until: null, updated_at: new Date().toISOString() }),
    }).catch(() => null);
    throw error;
  }
}

export async function getSallaAccessToken() {
  return autoRefreshSallaToken().catch(error => {
    if (process.env.SALLA_ACCESS_TOKEN) return process.env.SALLA_ACCESS_TOKEN;
    throw error;
  });
}

export async function sallaConnectionStatus() {
  const row = await credentialRow();
  if (!row) return { connected: Boolean(process.env.SALLA_ACCESS_TOKEN), source: process.env.SALLA_ACCESS_TOKEN ? 'environment' : 'none' };
  return {
    connected: row.status === 'connected' && Date.parse(row.refresh_expires_at || 0) > Date.now(),
    source: 'oauth', merchantId: row.merchant_id, merchantName: row.merchant_name,
    accessExpiresAt: row.access_expires_at, refreshExpiresAt: row.refresh_expires_at, status: row.status,
  };
}
