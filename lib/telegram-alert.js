export async function sendTelegramAlert(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { sent:false, configured:false };
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method:'POST', headers:{ 'content-type':'application/json' },
    body:JSON.stringify({ chat_id:chatId, text:String(message).slice(0, 3900), disable_web_page_preview:true }),
    signal:AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`Telegram delivery failed (${response.status})`);
  return { sent:true, configured:true };
}
