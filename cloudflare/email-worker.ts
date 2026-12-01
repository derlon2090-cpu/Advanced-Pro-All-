interface Env {
  VERCEL_APP_URL: string;
  INBOUND_EMAIL_WEBHOOK_SECRET: string;
}

export default {
  async email(message: ForwardableEmailMessage, env: Env): Promise<void> {
    const raw = await new Response(message.raw).text();
    const response = await fetch(`${env.VERCEL_APP_URL}/api/webhooks/inbound-email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-inbound-secret": env.INBOUND_EMAIL_WEBHOOK_SECRET,
      },
      body: JSON.stringify({
        messageId: message.headers.get("message-id") || crypto.randomUUID(),
        to: message.to.toLowerCase(),
        envelopeTo: message.to.toLowerCase(),
        xForwardedFor: message.headers.get("x-forwarded-for"),
        deliveredTo: message.headers.get("delivered-to"),
        forwardedTo: [message.headers.get("x-forwarded-to")].filter(Boolean),
        from: message.from,
        subject: message.headers.get("subject") || "",
        textBody: raw.slice(0, 40000),
      }),
    });
    if (!response.ok) throw new Error(`Inbound webhook rejected: ${response.status}`);
  },
};
