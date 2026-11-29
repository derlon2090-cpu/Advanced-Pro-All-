export async function sendTelegramNotification(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return { sent: false, reason: 'not_configured' };
  const response = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: String(text || '').slice(0, 3900),
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{ text: 'فتح لوحة المخزون وتدوير كلمة المرور', url: 'https://waleed.advpro.app' }]],
      },
    }),
  });
  return response.ok ? { sent: true } : { sent: false, reason: 'telegram_error' };
}
