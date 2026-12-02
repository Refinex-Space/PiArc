// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TranscriptList } from './TranscriptList.js';

const { estimate } = vi.hoisted(() => ({ estimate: vi.fn(() => 40) }));
vi.mock('../app/app-context.js', () => ({ useT: () => (id: string) => id }));
vi.mock('./services.js', () => ({
  useTurn: () => ({ running: false }),
  useTranscriptView: () => ({
    services: { heights: { estimate } },
    transcript: { row: () => undefined, cacheKey: (id: string) => id },
  }),
}));
vi.mock('./use-work-disclosures.js', () => ({
  useWorkDisclosures: (ids: readonly string[]) => ({ ids, openFor: () => undefined }),
}));

it('keeps the virtualizer measurements when the same history rerenders', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const ids = Array.from({ length: 1000 }, (_, i) => String(i));
  const noop = () => undefined;
  const render = (rows: string[]) => {
    act(() => {
      root.render(
        <TranscriptList
          ids={rows}
          following={true}
          focus={undefined}
          onNavigate={noop}
          onScroller={noop}
          onContent={noop}
          onRowCommitted={noop}
          loadEarlier={undefined}
        />,
      );
    });
  };
  try {
    render(ids);
    expect(estimate.mock.calls.length).toBeGreaterThanOrEqual(ids.length);
    estimate.mockClear();
    render(ids);
    expect(estimate).not.toHaveBeenCalled();
    render([...ids, 'next']);
    expect(estimate).toHaveBeenCalled();
  } finally {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
  }
});
