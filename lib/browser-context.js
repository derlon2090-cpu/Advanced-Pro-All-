export const isInAppBrowser = userAgent =>
  /WhatsApp|Telegram|Instagram|FBAN|FBAV|TikTok|musical\.ly|BytedanceWebview|Snapchat|\bwv\b/i.test(String(userAgent || ''));

export function browserFamily(userAgent) {
  const ua = String(userAgent || '');
  if (/Edg(?:A|iOS)?\//i.test(ua)) return 'Edge';
  if (/OPR\/|OPiOS\//i.test(ua)) return 'Opera';
  if (/SamsungBrowser\//i.test(ua)) return 'Samsung Internet';
  if (/(?:CriOS|Chrome|Chromium)\//i.test(ua)) return 'Chrome';
  if (/(?:FxiOS|Firefox)\//i.test(ua)) return 'Firefox';
  if (/Safari\//i.test(ua)) return 'Safari';
  return /Mobile/i.test(ua) ? 'Mobile' : 'Browser';
}

export function platformFamily(userAgent, platformHint = '', maxTouchPoints = 0) {
  const ua = String(userAgent || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua) || (/macintosh/.test(ua) && maxTouchPoints > 1)) return 'ios';
  if (/android/.test(ua)) return 'android';
  if (/windows/.test(ua)) return 'windows';
  if (/macintosh|mac os/.test(ua)) return 'macos';
  if (/linux/.test(ua)) return 'linux';
  return ['ios', 'android', 'windows', 'macos', 'linux'].includes(platformHint.toLowerCase())
    ? platformHint.toLowerCase() : 'other';
}

export function canonicalDeviceCore(userAgent, { screen, gpu, timeZone, clientHints = {} }) {
  return JSON.stringify([
    platformFamily(userAgent, clientHints.platform, clientHints.maxTouchPoints),
    browserFamily(userAgent), screen, gpu, timeZone,
  ]);
}
