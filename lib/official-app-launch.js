const apps = {
  crunchyroll: { scheme: 'crunchyroll://', ios: 'https://apps.apple.com/app/id329913454', android: 'https://play.google.com/store/apps/details?id=com.crunchyroll.crunchyroid' },
  chatgpt: { scheme: 'chatgpt://', ios: 'https://apps.apple.com/app/id6448311069', android: 'https://play.google.com/store/apps/details?id=com.openai.chatgpt' },
};

export function openOfficialApp(service) {
  const app = apps[service];
  const android = /Android/i.test(navigator.userAgent);
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const store = android ? app.android : app.ios;
  if (!android && !ios) {
    window.open(store, '_blank', 'noopener,noreferrer');
    return;
  }
  let timer;
  const cancel = () => {
    if (!document.hidden) return;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', cancel);
  };
  document.addEventListener('visibilitychange', cancel);
  timer = setTimeout(() => {
    document.removeEventListener('visibilitychange', cancel);
    if (!document.hidden && document.hasFocus()) location.assign(store);
  }, 1600);
  location.assign(app.scheme);
}

export const formatCredentials = (email, password) => 'البريد الإلكتروني: ' + email + '\nكلمة المرور: ' + password;
