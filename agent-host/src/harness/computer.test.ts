import { expect, it, vi } from 'vitest';
import { CoreBridge } from '../runtime/core-bridge.js';
import { computerTool } from './computer.js';

it('uses Core once and reports an uncertain action without replay', async () => {
  const send = vi.fn();
  const bridge = new CoreBridge(send);
  const tool = computerTool(bridge, 'session');
  const input = {
    op: 'act' as const,
    app: 'app',
    window: 'w',
    observation: 'o',
    action: { kind: 'clickElement' as const, element: 0 },
  };
  const result = tool.execute('call', input, undefined, undefined, undefined as never);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    method: 'computer/run',
    params: { sessionId: 'session', toolCallId: 'call', input },
  });
  const receipt = { results: [{ delivery: 'possiblySent', effect: 'unknown' }], stopped: true };
  expect(bridge.handleResponse({ jsonrpc: '2.0', id: 1, result: receipt })).toBe(true);
  const reply = await result;
  expect(reply).toMatchObject({ isError: true, details: { stopped: true } });
  const item = reply.content[0];
  expect(item?.type).toBe('text');
  if (item?.type === 'text') expect(item.text).toContain('possiblySent');
  expect(send).toHaveBeenCalledTimes(1);
});
