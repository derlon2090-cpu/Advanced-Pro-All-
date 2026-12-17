// Keep browser detection shared by the pre-auth guard and server binding gate.
export function detectInAppBrowser(userAgent = globalThis.navigator?.userAgent || '') {
  const ua = String(userAgent || '');
  if (/WhatsApp/i.test(ua)) return 'WhatsApp';
  if (/Telegram/i.test(ua)) return 'Telegram';
  if (/TikTok|BytedanceWebview|Musical_ly|musical\.ly/i.test(ua)) return 'TikTok';
  if (/Instagram/i.test(ua)) return 'Instagram';
  if (/Snapchat/i.test(ua)) return 'Snapchat';
  if (/FBAN|FBAV/i.test(ua)) return 'Facebook';
  if (/Twitter|TwitterAndroid|Twitter for iPhone|XWebView/i.test(ua)) return 'X';
  if (/\bLine\//i.test(ua)) return 'Line';
  if (/\bwv\b/i.test(ua)) return 'Android WebView';
  return null;
}

export const isInAppBrowser = userAgent => Boolean(detectInAppBrowser(userAgent));

export function approvedBrowserUrl(input) {
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && ['advpro.app', 'anime.advpro.app'].includes(url.hostname)
      && !url.username && !url.password && !url.port ? url : null;
  } catch { return null; }
}

export function chromeIntentUrl(input) {
  const url = approvedBrowserUrl(input);
  if (!url) return null;
  return `intent://${url.host}${url.pathname}${url.search}#Intent;scheme=https;package=com.android.chrome;end`;
}
