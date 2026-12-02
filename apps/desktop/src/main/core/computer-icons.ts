// Icons for the local app catalog. A packaged (UWP) app's launch path is a Shell namespace item,
// so Electron's app.getFileIcon only returns the generic document icon for it. The computer
// service reads the real icon in process and sends it as a base64 PNG, checked here.
import { imageType } from './session-images.js';

const MAX_ICON_BYTES = 64 * 1024;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;

/** A data URL for the service's PNG of a packaged app, or undefined when it is not one. */
export function packagedIconUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '' || !BASE64.test(value)) return undefined;
  if (value.length > Math.ceil(MAX_ICON_BYTES / 3) * 4) return undefined;
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > MAX_ICON_BYTES || imageType(bytes) !== 'image/png') return undefined;
  return `data:image/png;base64,${value}`;
}
