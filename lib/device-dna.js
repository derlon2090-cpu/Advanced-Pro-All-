import { parseDetailedDeviceInfo } from './device-info.js';
import { canonicalDeviceCore, platformFamily } from './browser-context.js';

const sha256 = async value => {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
};

const gpuRenderer = () => {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    const extension = gl?.getExtension('WEBGL_debug_renderer_info');
    return extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : gl?.getParameter(gl.RENDERER) || 'unknown';
  } catch { return 'unknown'; }
};

const canvasSignal = () => {
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    context.textBaseline = 'top'; context.font = '16px Arial';
    context.fillStyle = '#c2410c'; context.fillRect(2, 2, 40, 18);
    context.fillStyle = '#0a1428'; context.fillText('Advanced Pro أ', 4, 4);
    return canvas.toDataURL();
  } catch { return 'unavailable'; }
};

let currentDevice;
export function describeDevice() {
  currentDevice ||= readDevice();
  return currentDevice;
}

async function readDevice() {
  const ua = navigator.userAgent || '';
  let clientHints = { platform: navigator.userAgentData?.platform || '', mobile: navigator.userAgentData?.mobile, maxTouchPoints: navigator.maxTouchPoints || 0 };
  try {
    if (navigator.userAgentData?.getHighEntropyValues) clientHints = { ...clientHints, ...(await navigator.userAgentData.getHighEntropyValues(['architecture', 'bitness', 'model', 'platformVersion', 'uaFullVersion'])) };
    clientHints.brands = navigator.userAgentData?.brands || [];
  } catch {}
  const deviceInfo = parseDetailedDeviceInfo(ua, clientHints);
  return { deviceInfo, clientHints };
}

export async function collectDeviceDna() {
  const ua = navigator.userAgent || '';
  const { deviceInfo, clientHints } = await describeDevice();
  const platform = platformFamily(ua);
  const screenShape = [Math.max(screen.width, screen.height), Math.min(screen.width, screen.height)].join('x');
  const dprBucket = (Math.round((window.devicePixelRatio || 1) * 4) / 4).toFixed(2);
  const cores = String(navigator.hardwareConcurrency || 0);
  const audio = (() => {
    try { const context = new (window.AudioContext || window.webkitAudioContext)(); const value = `${context.sampleRate}:${context.destination.maxChannelCount}`; context.close(); return value; }
    catch { return 'unavailable'; }
  })();
  const raw = { gpu: gpuRenderer(), screen: screenShape, platform, dpr: dprBucket, cores };
  const entries = await Promise.all(Object.entries(raw).map(async ([key, value]) => [key, await sha256(`${key}:${value}`)]));
  const physicalSignals = Object.fromEntries(entries);
  const physicalCoreDna = await sha256(Object.keys(physicalSignals).sort().map(key => physicalSignals[key]).join('|'));
  const hardware = {
    screen: screenShape,
    gpu: physicalSignals.gpu,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
  };
  const [browserDna, legacyBrowserDna] = await Promise.all([
    sha256(canonicalDeviceCore(ua, { ...hardware, clientHints })),
    sha256([ua, canvasSignal(), audio].join('|')),
  ]);
  return { physicalCoreDna, browserDna, legacyBrowserDna, hardware, physicalSignals, deviceName: deviceInfo.label, deviceInfo, clientHints };
}

