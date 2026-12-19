const { portal, interval } = document.documentElement.dataset;
const button = document.querySelector('.refresh');
const status = document.querySelector('output');

async function checkAvailability() {
  if (button.disabled) return;
  button.disabled = true;
  status.textContent = 'جارٍ التحقق…';
  try {
    const response = await fetch('/api/public/portal-status', {
      cache: 'no-store', signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error();
    const data = await response.json();
    const enabled = data.portals?.[portal]?.enabled;
    if (enabled === false) return location.reload();
    if (enabled !== true) throw new Error();
    status.textContent = 'الصيانة مستمرة. سنعيد التحقق بعد 30 ثانية.';
  } catch {
    status.textContent = 'تعذّر الاتصال. سنحاول مجددًا بعد 30 ثانية.';
  } finally {
    button.disabled = false;
  }
}
button.addEventListener('click', checkAvailability);
setInterval(checkAvailability, Number(interval));
