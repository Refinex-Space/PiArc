// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DEFAULT_PREFERENCES } from '../../shared/preferences.js';
import { AppProvider } from '../app/app-context.js';
import { SessionTranscript } from '../store/transcript.js';
import { PreparationCard } from './PreparationCard.js';

it('fetches the Core plan after its tool completes in an already running turn', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const plan = {
    id: 'plan',
    action: 'gitInit',
    status: 'pending',
    ready: false,
    directory: '/workspace',
    program: '/git',
    version: '2',
    platform: 'fixture',
    expiresAt: Date.now() + 50000,
    fingerprint: 'f',
    purpose: 'track the draft',
  };
  const git = vi
    .fn()
    .mockResolvedValueOnce(JSON.stringify({ result: null }))
    .mockResolvedValue(JSON.stringify({ result: plan }));
  Object.assign(window, { piarc: { git, onAppEvent: () => () => undefined } });
  const node = document.createElement('div');
  document.body.append(node);
  const root = createRoot(node);
  const transcript = new SessionTranscript();
  const props = { sessionId: 's', running: true, transcript };
  const complete = (tool: string, seq: number) => {
    transcript.apply([
      {
        method: 'item/completed',
        params: {
          sessionId: 's',
          seq,
          ts: seq,
          turnId: 'turn',
          item: {
            type: 'dynamicToolCall',
            itemId: `call-${String(seq)}`,
            status: 'completed',
            tool,
            arguments: {},
            output: 'done',
          },
        },
      },
    ]);
  };
  try {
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
          <PreparationCard {...props} />
        </AppProvider>,
      );
      await Promise.resolve();
    });
    expect(git).toHaveBeenCalledTimes(1);
    act(() => {
      complete('AnotherTool', 1);
    });
    expect(git).toHaveBeenCalledTimes(1);
    await act(async () => {
      complete('PrepareWorkspace', 2);
      await Promise.resolve();
    });
    expect(
      node.querySelector('[data-testid="preparation-card"]')?.getAttribute('data-status'),
    ).toBe('pending');
    expect(git).toHaveBeenCalledTimes(2);
    expect(node.querySelector<HTMLButtonElement>('.button-primary')?.disabled).toBe(true);
    expect(node.querySelector<HTMLButtonElement>('button')?.disabled).toBe(false);
  } finally {
    act(() => {
      root.unmount();
    });
    node.remove();
    vi.unstubAllGlobals();
  }
});
