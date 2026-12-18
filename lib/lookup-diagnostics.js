import { randomUUID } from 'node:crypto';

export async function sallaOrderError(response, context) {
  if (context && response.status === 401) {
    // Salla includes the caller's address in this error. Never forward the body.
    const body = await response.text().catch(() => '');
    context.reason = /IP (?:whitelist|allowlist)|IP address.{0,120}not allowed/i.test(body)
      ? 'SALLA_IP_BLOCKED' : 'SALLA_API_UNAUTHORIZED';
  }
  return Object.assign(new Error('Salla order list failed'), {status:response.status});
}

// Only internal reason constants and known protocol codes may reach the log.
export function lookupDiagnostics(requestId = randomUUID()) {
  const started = Date.now();
  return (step, reason, error, upstreamStatus = error?.status) => {
    const code = error?.cause?.code || error?.code;
    const timeout = ['TimeoutError','AbortError'].includes(error?.name);
    const errorCode = timeout ? 'TIMEOUT'
      : typeof code === 'string' && /^(?:PGRST\d{3}|23505|23502|23503|23514|42501|42703|42P01|42883|40001|40P01|57014|53300|22P02|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|SOCKET)|invalid_grant|invalid_client)$/.test(code) ? code : null;
    console.error(JSON.stringify({
      requestId, step, reason, upstreamStatus:Number.isInteger(upstreamStatus) && upstreamStatus >= 100 && upstreamStatus <= 599 ? upstreamStatus : null,
      errorCode, durationMs:Math.max(0, Date.now() - started),
    }));
  };
}

export async function upstreamError(response) {
  const payload = await response.json().catch(() => null);
  return Object.assign(new Error('Upstream request failed'), {status:response.status, code:payload?.code});
}
