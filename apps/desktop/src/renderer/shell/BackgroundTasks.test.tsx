// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TasksCard } from './BackgroundTasks.js';

const { t, tasks } = vi.hoisted(() => ({
  t: vi.fn((key: string, parts?: { seconds: number }) => (parts ? String(parts.seconds) : key)),
  tasks: Array.from({ length: 101 }, (_, i) => ({
    taskId: String(i),
    kind: 'command',
    ownerSessionId: 's',
    title: 'Task',
    status: i ? 'completed' : 'running',
    startedAt: 1000,
    ...(i ? { endedAt: 3000 } : {}),
  })),
}));
vi.mock('../app/app-context.js', () => ({ useT: () => t }));
vi.mock('../store/hooks.js', () => ({ useTasks: () => tasks }));

it('updates only the live duration and suspends its clock while the task surface is hidden', () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const durations = () => t.mock.calls.filter(([key]) => key === 'bgTasks.duration').length;
  const tick = () => {
    act(() => {
      vi.advanceTimersByTime(1000);
    });
  };
  const change = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };
  try {
    act(() => {
      root.render(<TasksCard sessionId="s" />);
    });
    t.mockClear();
    tick();
    expect(durations()).toBe(1);
    change('hidden');
    t.mockClear();
    tick();
    expect(durations()).toBe(0);
    change('visible');
    expect(host.querySelector('.bg-task-duration')?.textContent).toBe('11');
  } finally {
    act(() => {
      root.unmount();
    });
    host.remove();
    visibility.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
