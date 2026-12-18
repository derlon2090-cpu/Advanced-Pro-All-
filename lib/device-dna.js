import { parseDetailedDeviceInfo } from './device-info.js';

let currentDevice;
export function describeDevice() {
  currentDevice ||= readDevice();
  return currentDevice;
}

async function readDevice() {
  const ua = navigator.userAgent || '';
  let clientHints = { platform: navigator.userAgentData?.platform || '', mobile: navigator.userAgentData?.mobile, maxTouchPoints: navigator.maxTouchPoints || 0 };
  try {
    if (navigator.userAgentData?.getHighEntropyValues) clientHints = { ...clientHints, ...(await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion'])) };
    clientHints.brands = navigator.userAgentData?.brands || [];
  } catch {}
  const deviceInfo = parseDetailedDeviceInfo(ua, clientHints);
  return { deviceInfo, clientHints };
}

export async function collectDeviceDna() {
  const { deviceInfo, clientHints } = await describeDevice();
  return { deviceName: deviceInfo.label, clientHints };
}
