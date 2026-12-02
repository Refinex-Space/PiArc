import { describe, expect, it } from 'vitest';

import { packagedIconUrl } from './computer-icons.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

describe('packagedIconUrl', () => {
  // A packaged (UWP) app's launch path is a Shell namespace item, so app.getFileIcon only
  // returns the generic document icon for it; the service reads the real icon in process.
  it('turns the service PNG of a packaged app into a data URL', () => {
    const base64 = PNG.toString('base64');
    expect(packagedIconUrl(base64)).toBe(`data:image/png;base64,${base64}`);
  });

  it('refuses anything but a small base64 PNG', () => {
    expect(packagedIconUrl(undefined)).toBeUndefined();
    expect(packagedIconUrl(null)).toBeUndefined();
    expect(packagedIconUrl(42)).toBeUndefined();
    expect(packagedIconUrl('')).toBeUndefined();
    expect(packagedIconUrl('not base64!')).toBeUndefined();
    // A JPEG signature is not accepted as an app icon.
    expect(
      packagedIconUrl(Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64')),
    ).toBeUndefined();
    const huge = Buffer.concat([PNG, Buffer.alloc(64 * 1024)]).toString('base64');
    expect(packagedIconUrl(huge)).toBeUndefined();
  });
});
