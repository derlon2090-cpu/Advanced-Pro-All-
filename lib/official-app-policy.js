const WEB_BROWSER_PATTERNS = [
  [/Samsung Internet|SamsungBrowser/i, 'Samsung Internet'],
  [/Microsoft Edge|\bEdge\b|\bEdg\//i, 'Edge'],
  [/Google Chrome|\bChrome\b|\bCriOS\b/i, 'Chrome'],
  [/Mozilla Firefox|\bFirefox\b|\bFxiOS\b/i, 'Firefox'],
  [/\bSafari\b/i, 'Safari'],
  [/\bOpera\b|\bOPR\//i, 'Opera'],
  [/Web Browser|Desktop Browser/i, 'Web Browser'],
];

const OFFICIAL_APP_PATTERNS = [
  [/ChatGPT\s+(?:Mobile|Desktop)\s+App|ChatGPT\s+App/i, 'ChatGPT App'],
  [/Crunchyroll\s+App|iOS\s+App|Android\s+App|Windows\s+App/i, 'Crunchyroll App'],
  [/Apple\s+TV/i, 'Apple TV'],
  [/Android\s+TV/i, 'Android TV'],
  [/Smart\s+TV/i, 'Smart TV'],
];

export function classifyOfficialAppClient(value) {
  const source = typeof value === 'string'
    ? value
    : [value?.subject, value?.snippet, value?.deviceLabel, value?.device, value?.browser, value?.clientAgent].filter(Boolean).join('\n');
  const browser = WEB_BROWSER_PATTERNS.find(([pattern]) => pattern.test(source));
  if (browser) return { type: 'browser', clientAgent: browser[1], browserBlocked: true };
  const app = OFFICIAL_APP_PATTERNS.find(([pattern]) => pattern.test(source));
  if (app) return { type: 'official_app', clientAgent: app[1], browserBlocked: false };
  return { type: 'unknown', clientAgent: null, browserBlocked: false };
}

export const browserLoginBlockedResponse = Object.freeze({
  code: 'BROWSER_LOGIN_BLOCKED',
  title: 'تم حظر الموافقة — الدخول من المتصفح غير مسموح',
  message: 'تم رصد محاولة تسجيل دخول عبر متصفح ويب. وفقًا لسياسة الاشتراك، يُسمح بالدخول عبر التطبيق الرسمي فقط. يرجى إغلاق المتصفح والدخول من التطبيق الرسمي لإظهار زر الموافقة.',
});
