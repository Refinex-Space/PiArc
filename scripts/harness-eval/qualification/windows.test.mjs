import { expect, it } from 'vitest';
import { nativeArchitecture, repairedWire } from './windows.mjs';

it('recognizes native Windows 11 clients and rejects servers and emulated drivers', () => {
  expect(nativeArchitecture({ product: 1, build: 26100, cpu: 9 }, 'x64')).toBe('x64');
  expect(nativeArchitecture({ product: 1, build: 26100, cpu: 12 }, 'arm64')).toBe('arm64');
  expect(() => nativeArchitecture({ product: 3, build: 26100, cpu: 9 }, 'x64')).toThrow();
  expect(() => nativeArchitecture({ product: 1, build: 19045, cpu: 9 }, 'x64')).toThrow();
  expect(() => nativeArchitecture({ product: 1, build: 26100, cpu: 12 }, 'x64')).toThrow();
});
it('requires both architecture and the actual before-and-after project result', () => {
  const r = {
    desktop: { platform: 'win32', architecture: 'arm64' },
    driverArchitecture: 'arm64',
    projectExitBefore: 1,
    projectExitAfter: 0,
    originalTestPreserved: true,
    providerRequests: 4,
    wire: 'anthropic_messages',
  };
  expect(repairedWire(r, 'arm64')).toBe('anthropic_messages');
  expect(repairedWire(r, 'x64')).toBeUndefined();
  expect(repairedWire({ ...r, originalTestPreserved: false }, 'arm64')).toBeUndefined();
  expect(repairedWire({ ...r, projectExitAfter: 1 }, 'arm64')).toBeUndefined();
});
