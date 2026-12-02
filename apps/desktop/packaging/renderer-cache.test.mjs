// Forge runs both renderer servers concurrently. Each Vite optimizer owns its cache.
import path from 'node:path';
import { resolveConfig } from 'vite';
import { expect, it } from 'vitest';

it('keeps the script host optimizer from replacing the workbench dependencies', async () => {
  /** @param {string} name */
  const config = (name) =>
    resolveConfig(
      { configFile: path.resolve(import.meta.dirname, '..', name), logLevel: 'silent' },
      'serve',
    );
  const [workbench, host] = await Promise.all([
    config('vite.renderer.config.ts'),
    config('vite.browser-host.config.ts'),
  ]);
  expect(host.cacheDir).not.toBe(workbench.cacheDir);
});
