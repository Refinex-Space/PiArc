// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DEFAULT_PREFERENCES } from '../../shared/preferences.js';
import { AppProvider } from '../app/app-context.js';
import { PreparationCard } from './PreparationCard.js';

it('keeps a reopened manual Git handoff idle until the developer requests a check', async () => {
  vi.useFakeTimers();
  const plan = {
    action: 'obtainGit',
    id: 'manual',
    fingerprint: 'fixture',
    directory: '/work',
    purpose: 'Check Git',
    program: 'Git',
    version: '',
    platform: 'macos/aarch64',
    expiresAt: Date.now() - 3600_000,
    ready: true,
    status: 'pending',
  };
  const git = vi
    .fn<(_id: string, request: { op: string }) => Promise<string>>()
    .mockResolvedValue(JSON.stringify({ result: plan }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('piarc', { git, onAppEvent: () => () => undefined });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => {
      root.render(
        <AppProvider
          initial={{
            platform: 'darwin',
            locale: 'zh-CN',
            preferences: { ...DEFAULT_PREFERENCES, language: 'zh-CN' },
            focused: true,
            notificationsSupported: false,
          }}
        >
          <PreparationCard sessionId="returned" running={false} />
        </AppProvider>,
      );
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(git).toHaveBeenCalledTimes(1);
    expect(node.querySelector('a')?.getAttribute('href')).toBe('https://git-scm.com/install/mac');
    expect(node.querySelector('.approval-actions button')?.textContent).toBe(
      '继续处理，暂不准备 Git',
    );
    const recheck = node.querySelector<HTMLButtonElement>('.button-primary');
    expect(recheck?.textContent).toBe('重新检测 Git');
    git.mockResolvedValue(JSON.stringify({ result: { ...plan, reason: 'gitStillMissing' } }));
    await act(async () => {
      recheck?.click();
      await Promise.resolve();
    });
    expect(node.querySelector('[role="status"]')?.textContent).toContain('仍找不到 Git');
    expect(git).toHaveBeenCalledTimes(2);
  } finally {
    act(() => {
      root.unmount();
    });
    node.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
