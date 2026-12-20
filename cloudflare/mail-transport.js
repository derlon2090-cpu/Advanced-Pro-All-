// Never forward webhook credentials or email content to a redirect target.
export async function postMail(url, options) {
  const response = await fetch(url, {...options, redirect:'manual'}).catch(() => {
    throw new Error('inbound_network_failed');
  });
  const status = response.status;
  if (status >= 300 && status < 400) {
    console.error('inbound_redirect_blocked', {webhook_http_status:status});
    throw new Error('inbound_redirect_blocked');
  }
  console.info('inbound_webhook_response', {webhook_http_status:status});
  if (!response.ok) throw new Error('inbound_webhook_failed '+status);
}
