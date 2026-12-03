// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { DEFAULT_PREFERENCES } from '../../shared/preferences.js';
import { AppProvider } from '../app/app-context.js';
import { PreparationCard } from './PreparationCard.js';

it('shows the scoped Node plan and reports installation separately from project tests', async () => {
  const distribution = {
    source: 'https://nodejs.org/dist/v24.22.3/node-v24.22.3-darwin-arm64.tar.gz',
    archive: 'tar.gz',
    size: 53084299,
    sha256: 'b'.repeat(64),
    destination: '/private/项目工具/node',
    route: 'manual',
  };
  const plan = {
    id: 'p',
    action: 'installNode',
    purpose: 'Run project tests',
    directory: '/workspace',
    program: distribution.destination + '/bin/node',
    version: '24.22.3',
    platform: 'darwin-arm64',
    fingerprint: 'revision',
    status: 'pending',
    ready: true,
    expiresAt: Date.now() + 60_000,
    distribution,
  };
  const git = vi
    .fn<(_id: string, request: { op: string }) => Promise<string>>()
    .mockResolvedValueOnce(JSON.stringify({ result: plan }))
    .mockResolvedValue(JSON.stringify({ result: { ...plan, status: 'succeeded', ready: false } }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('piarc', { git, onAppEvent: () => () => undefined });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  async function show(sessionId: string) {
    await act(async () => {
      root.render(
        <AppProvider
          initial={{
            platform: 'darwin',
            locale: 'en',
            focused: true,
            notificationsSupported: true,
            preferences: { ...DEFAULT_PREFERENCES, language: 'en' },
          }}
        >
          <PreparationCard key={sessionId} sessionId={sessionId} running={false} />
        </AppProvider>,
      );
      await Promise.resolve();
    });
  }
  try {
    await show('s');
    expect(node.querySelector('strong')?.textContent).toContain('Node.js 24.22.3');
    expect(node.textContent).toContain(plan.directory);
    expect(node.textContent).toContain(distribution.destination);
    expect(node.textContent).toContain(distribution.sha256);
    expect(node.textContent).toContain('53,084,299');
    const review = node.querySelector<HTMLButtonElement>('.button-primary');
    expect(review?.textContent).toBe('Review installation…');
    await act(async () => {
      review?.click();
      await Promise.resolve();
    });
    expect(git).toHaveBeenCalledWith(
      's',
      { op: 'decidePreparation', id: 'p', fingerprint: 'revision', decision: 'approve' },
      undefined,
    );
    expect(node.querySelector('[role="status"]')?.textContent).toContain('project checks');
    expect(node.querySelector('.button-primary')).toBeNull();
    git.mockResolvedValue(
      JSON.stringify({
        result: { ...plan, status: 'unknown', ready: false, observedInstalled: true },
      }),
    );
    await show('reopened');
    expect(node.querySelector('section')?.dataset.status).toBe('unknown');
    expect(node.querySelector('[role="status"]')?.textContent).toContain(
      'matching executable is present',
    );
    expect(node.querySelector('button')).toBeNull();
    git.mockResolvedValue(
      JSON.stringify({
        result: { ...plan, status: 'unknown', ready: false, observedInstalled: false },
      }),
    );
    await show('unverified');
    expect(node.querySelector('[role="status"]')?.textContent).toContain('could not verify');
  } finally {
    act(() => {
      root.unmount();
    });
    node.remove();
    vi.unstubAllGlobals();
  }
});
