import { createHmac } from 'node:crypto';

export function trustedAdminBrowser() {
  const browser = '9'.repeat(64);
  const sign = value => createHmac('sha256', process.env.DEVICE_BINDING_SECRET).update(value).digest('hex');
  return { cookie:'admin_trusted_device=' + browser + '.' + sign('cookie:' + browser), deviceHash:sign('browser:' + browser) };
}
