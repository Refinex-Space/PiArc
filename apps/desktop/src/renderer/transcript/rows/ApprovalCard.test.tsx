// @vitest-environment happy-dom
// A desktop or environment operation is allowed only through the main process's native
// confirmation. The card used to send "allow once" straight to Core, which refuses it with
// "This operation requires one matching native confirmation", so nothing could be allowed.
import type { ApprovalRequest } from '@piarc/protocol';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_PREFERENCES } from '../../../shared/preferences.js';
import { AppProvider } from '../../app/app-context.js';
import { ApprovalCard } from './ApprovalCard.js';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function card(tool: string): ApprovalRequest {
  return {
    sessionId: 's1',
    requestId: '0b6f4a8e-2f5e-4c8e-9a51-6d3c2b1a0f9e',
    revision: 3,
    connectionEpoch: 2,
    kind: 'command',
    tool,
    command: 'Read window and control structure for this session.',
  };
}

let unmount: (() => void) | undefined;
let answered: unknown[];
let confirmed: unknown[];

beforeEach(() => {
  answered = [];
  confirmed = [];
  Object.assign(window, {
    piarc: {
      onAppEvent: () => () => undefined,
      answerApproval: (answer: unknown) => {
        answered.push(answer);
        return Promise.resolve('{"status":"applied"}');
      },
      confirmEnvironmentOperation: (answer: unknown) => {
        confirmed.push(answer);
        return Promise.resolve('{"status":"applied"}');
      },
      resendSnapshots: () => Promise.resolve(),
    },
  });
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
});

async function render(request: ApprovalRequest): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <AppProvider
        initial={{
          platform: 'win32',
          preferences: { ...DEFAULT_PREFERENCES, language: 'en' },
          locale: 'en',
          focused: true,
          notificationsSupported: true,
        }}
      >
        <ApprovalCard request={request} />
      </AppProvider>,
    );
    await Promise.resolve();
  });
  unmount = () => {
    act(() => {
      root.unmount();
    });
    container.remove();
  };
  return container;
}

async function press(container: HTMLElement, label: string) {
  const button = [...container.querySelectorAll('button')].find((b) =>
    b.textContent.includes(label),
  );
  if (!button) throw new Error(`no ${label} button`);
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
}

describe('ApprovalCard native confirmation', () => {
  for (const tool of ['ComputerControl', 'EnvironmentChange']) {
    it(`sends "allow once" on a ${tool} card through the native confirmation`, async () => {
      const container = await render(card(tool));
      await press(container, 'Allow once');
      expect(answered).toEqual([]);
      expect(confirmed).toEqual([
        {
          sessionId: 's1',
          requestId: '0b6f4a8e-2f5e-4c8e-9a51-6d3c2b1a0f9e',
          revision: 3,
          connectionEpoch: 2,
          decision: 'allowOnce',
        },
      ]);
    });
  }

  it('asks about a desktop operation on its target app, not a command in a directory', async () => {
    const container = await render({ ...card('ComputerControl'), cwd: 'Windows Calculator' });
    expect(container.textContent).toContain('Allow this desktop operation?');
    expect(container.textContent).toContain('Windows Calculator');
    expect(container.textContent).not.toContain('Working directory');
  });

  it('still denies a native card directly, without a confirmation', async () => {
    const container = await render(card('ComputerControl'));
    await press(container, 'Decline');
    expect(confirmed).toEqual([]);
    expect(answered).toMatchObject([{ decision: 'deny' }]);
  });

  it('answers an ordinary command card directly', async () => {
    const container = await render(card('Bash'));
    await press(container, 'Allow once');
    expect(confirmed).toEqual([]);
    expect(answered).toMatchObject([{ decision: 'allowOnce' }]);
  });
});
