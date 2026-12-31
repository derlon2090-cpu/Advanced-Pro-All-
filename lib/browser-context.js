export { isInAppBrowser } from './in-app-browser.js';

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

// A desktop-mode UA can omit Android. Accept an explicit platform signal only
// for that ambiguous UA, never touch count, architecture or an incoming email.
export function androidDesktopMode(userAgent,platformHint) {
  const ua=String(userAgent||'');
  return /\bLinux\b/i.test(ua) && !/\b(?:Android|CrOS|Windows|Macintosh|iPhone|iPad|Tizen|webOS|SmartTV|TV|Xbox|PlayStation)\b/i.test(ua)
    && typeof platformHint==='string' && /^(?:Android|"Android")$/i.test(platformHint.trim());
}

export function platformFamily(userAgent, platformHint = '', maxTouchPoints = 0) {
  const ua = String(userAgent || '').toLowerCase();
  if(typeof platformHint!=='string')platformHint='';
  if (/iphone|ipad|ipod/.test(ua) || (/macintosh/.test(ua) && maxTouchPoints > 1)) return 'ios';
  if (/android/.test(ua)||androidDesktopMode(ua,platformHint)) return 'android';
  if (/windows/.test(ua)) return 'windows';
  if (/macintosh|mac os/.test(ua)) return 'macos';
  if (/linux/.test(ua)) return 'linux';
  return ['ios', 'android', 'windows', 'macos', 'linux'].includes(platformHint.toLowerCase())
    ? platformHint.toLowerCase() : 'other';
}

export function canonicalDeviceCore(userAgent, { clientHints = {} } = {}) {
  return JSON.stringify([
    platformFamily(userAgent, clientHints.platform, clientHints.maxTouchPoints),
    browserFamily(userAgent),
  ]);
}
