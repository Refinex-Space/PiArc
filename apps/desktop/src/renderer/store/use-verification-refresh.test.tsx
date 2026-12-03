// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { TaskList } from './tasks.js';
import { SessionTranscript } from './transcript.js';
import { useVerificationRefresh } from './use-verification-refresh.js';
import { parseWindow } from './history-window.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

it('does not read verification for ordinary answers or unrelated task snapshots', async () => {
  const transcript = new SessionTranscript();
  const tasks = new TaskList();
  const read = vi.fn(() => Promise.resolve('{"start":0,"items":[],"verification":[]}'));
  const root = createRoot(document.createElement('div'));
  function View({ focused }: { readonly focused: boolean }) {
    useVerificationRefresh(transcript, read, 'root', 'root', tasks, focused);
    return null;
  }
  act(() => {
    root.render(<View focused />);
  });
  await act(async () => {
    transcript.apply([
      { method: 'turn/started', params: { turnId: 'qa' } },
      {
        method: 'item/completed',
        params: {
          turnId: 'qa',
          ts: 1000,
          item: {
            itemId: 'answer',
            type: 'agentMessage',
            text: 'All tests passed.',
            status: 'completed',
          },
        },
      },
      { method: 'turn/completed', params: { turnId: 'qa', status: 'completed' } },
    ]);
    tasks.apply({ revision: 5, tasks: [] });
    await Promise.resolve();
  });
  act(() => {
    root.render(<View focused={false} />);
  });
  act(() => {
    root.render(<View focused />);
  });
  expect(read).not.toHaveBeenCalled();
  act(() => {
    root.unmount();
  });
});

it('checks a provisional foreground observation again when its own tool ends', async () => {
  const transcript = new SessionTranscript();
  const view = createRoot(document.createElement('div'));
  const owner = { root: 'root', session: 'root' };
  const item = { itemId: 'browser', type: 'browser', arguments: { script: 'read local heading' } };
  const receipt = (status: 'running' | 'succeeded') =>
    JSON.stringify({
      start: 0,
      items: [
        {
          entryId: 'entry',
          turnId: 'turn',
          item: { ...item, status: 'completed' },
          verificationId: 'attempt',
        },
      ],
      verification: [
        {
          attemptId: 'attempt',
          rootSessionId: 'root',
          sessionId: 'root',
          toolCallId: 'browser',
          turnId: 'turn',
          kind: 'browser',
          status,
          applicability: 'observationOnly',
          startedAt: 1000,
          platform: 'macos/aarch64',
        },
      ],
    });
  const read = vi.fn(() => Promise.resolve(receipt('succeeded')));
  function View() {
    useVerificationRefresh(transcript, read, owner.root, owner.session, undefined, true);
    return null;
  }
  act(() => {
    view.render(<View />);
  });
  await act(async () => {
    transcript.apply([
      { method: 'turn/started', params: { turnId: 'turn' } },
      {
        method: 'item/started',
        params: { turnId: 'turn', ts: 1000, item: { ...item, status: 'inProgress' } },
      },
    ]);
    const pending = parseWindow(receipt('running'), owner);
    transcript.updateVerification(pending.items, transcript.verificationRevision());
    expect(transcript.verificationRows()[0]?.fact.status).toBe('running');
    transcript.apply([
      {
        method: 'item/completed',
        params: { turnId: 'turn', ts: 1001, item: { ...item, status: 'completed' } },
      },
      { method: 'turn/completed', params: { turnId: 'turn', status: 'completed' } },
    ]);
    await Promise.resolve();
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(transcript.verificationRows()[0]?.fact.status).toBe('succeeded');
  act(() => {
    view.unmount();
  });
});
