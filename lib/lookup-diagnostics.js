import { randomUUID } from 'node:crypto';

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
