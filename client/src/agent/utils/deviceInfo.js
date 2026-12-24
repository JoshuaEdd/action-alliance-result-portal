// Best-effort device/browser details stored with each photo. Every field is
// optional: unavailable values are simply left out, never guessed.
export function getDeviceInfo() {
  if (typeof navigator === 'undefined') return null;
  const info = {};
  if (typeof navigator.userAgent === 'string') info.userAgent = navigator.userAgent.slice(0, 300);
  if (typeof navigator.platform === 'string' && navigator.platform) info.platform = navigator.platform.slice(0, 100);
  if (typeof navigator.language === 'string' && navigator.language) info.language = navigator.language;
  if (typeof window !== 'undefined') {
    if (window.screen?.width && window.screen?.height) {
      info.screen = `${window.screen.width}x${window.screen.height}`;
    }
    if (window.innerWidth && window.innerHeight) {
      info.viewport = `${window.innerWidth}x${window.innerHeight}`;
    }
  }
  if (typeof navigator.deviceMemory === 'number') info.deviceMemoryGb = navigator.deviceMemory;
  if (typeof navigator.hardwareConcurrency === 'number') info.hardwareConcurrency = navigator.hardwareConcurrency;
  if (typeof navigator.maxTouchPoints === 'number') info.touchPoints = navigator.maxTouchPoints;
  if (typeof navigator.onLine === 'boolean') info.online = navigator.onLine;
  return Object.keys(info).length ? info : null;
}
