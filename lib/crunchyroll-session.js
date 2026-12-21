const lifetime = 15 * 60 * 1000;

// This deadline controls the details page only. Device binding and vault checks stay separate.
export async function orderSession(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const key = 'ap_crunchy_until:' + Array.from(new Uint8Array(digest, 0, 16),
    byte => byte.toString(16).padStart(2, '0')).join('');
  let until = history.state?.crunchySession?.key === key ? history.state.crunchySession.until : null;
  try {
    const saved = localStorage.getItem(key);
    if (until == null && saved !== null) until = Number(saved);
  } catch { /* History still survives reloads when storage is disabled. */ }

  const expired = () => until != null && (!Number.isFinite(until) || until <= Date.now() || until > Date.now() + lifetime);
  function watch(onExpire, fresh = false) {
    // A reload in an older tab must not overwrite a newer lookup's deadline.
    if (fresh || until == null) {
      until = Date.now() + lifetime;
      try { localStorage.setItem(key, String(until)); } catch {}
    }
    history.replaceState({...history.state, crunchySession:{key, until}}, '');
    let timer;
    function stop() {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', check);
      window.removeEventListener('focus', check);
    }
    function check() {
      clearTimeout(timer);
      if (expired()) {
        stop();
        onExpire();
        return;
      }
      timer = setTimeout(check, until - Date.now());
    }
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    window.addEventListener('focus', check);
    check();
    return stop;
  }
  return {expired, watch};
}
