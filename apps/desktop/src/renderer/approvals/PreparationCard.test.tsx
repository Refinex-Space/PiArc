// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { DEFAULT_PREFERENCES } from '../../shared/preferences.js';
import { AppProvider } from '../app/app-context.js';
import { PreparationCard } from './PreparationCard.js';

it('keeps the settled decision when earlier snapshots arrive late', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const plan = {
    action: 'gitInit',
    status: 'pending',
    ready: true,
    id: 'p',
    fingerprint: 'f',
    purpose: 'draft',
    directory: '/fixture',
    program: '/git',
    version: '2',
    platform: 'fixture',
    expiresAt: Date.now() + 600_000,
  };
  const pending = JSON.stringify({ result: plan });
  const late = Promise.withResolvers<string>();
  const choice = Promise.withResolvers<string>();
  const git = vi
    .fn<(_id: string, request: { op: string }) => Promise<string>>()
    .mockResolvedValueOnce(pending)
    .mockImplementation((_id, request) =>
      request.op === 'decidePreparation' ? choice.promise : late.promise,
    );
  vi.stubGlobal('piarc', { git, onAppEvent: () => () => undefined });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  async function render(running: boolean) {
    await act(async () => {
      root.render(
        <AppProvider
          initial={{
            platform: 'darwin',
            preferences: { ...DEFAULT_PREFERENCES, language: 'en' },
            locale: 'en',
            focused: true,
            notificationsSupported: true,
          }}
        >
          <PreparationCard sessionId="s" running={running} />
        </AppProvider>,
      );
      await Promise.resolve();
    });
  }
  try {
    await render(false);
    const approve = node.querySelector<HTMLButtonElement>('.button-primary');
    expect(approve).not.toBeNull();
    act(() => {
      approve?.click();
    });
    await render(true);
    await render(false);
    await act(async () => {
      choice.resolve(JSON.stringify({ result: { ...plan, status: 'succeeded', ready: false } }));
      await choice.promise;
    });
    expect(node.querySelector('section')?.dataset.status).toBe('succeeded');
    await act(async () => {
      late.resolve(pending);
      await late.promise;
    });
    expect(node.querySelector('section')?.dataset.status).toBe('succeeded');
    expect(node.querySelectorAll('button')).toHaveLength(0);
  } finally {
    act(() => {
      root.unmount();
    });
    node.remove();
    vi.unstubAllGlobals();
  }
});
