export async function notifyTransferLock(orderNumber) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_ADMIN_CHAT_ID;
  if (!token || !chatId) return false;
  const result = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: `قفل نقل الجهاز بعد 3 محاولات خاطئة. الطلب: ${orderNumber}` }),
    signal: AbortSignal.timeout(5000),
  });
  return result.ok;
}
