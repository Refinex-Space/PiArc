import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import { plainInput } from './input.js';
import { SessionRegistry } from './session-registry.js';
import { openWorkspace } from './workspace.js';

describe('a session that reopens', () => {
  it('takes a prompt that arrives while it reopens once it is open again', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'piarc-reopen-'));
    vi.stubEnv('PI_CODING_AGENT_DIR', dir);
    const workspace = await openWorkspace(dir, dir, new InMemoryCredentialStore());
    const faux = fauxProvider({ provider: 'test-reopen', models: [{ id: 'chat' }] });
    workspace.modelRuntime.registerNativeProvider(faux.provider);
    let completed = Promise.withResolvers<undefined>();
    const registry = new SessionRegistry({
      workspace,
      tools: { kind: 'pi-native' },
      isTrusted: () => Promise.resolve(false),
      log: () => undefined,
      sinkFor: () => ({
        event: (method) => {
          if (method === 'turn/completed') completed.resolve(undefined);
        },
        delta: () => undefined,
        replaceable: () => undefined,
      }),
    });
    const id = 'reopen-test';
    faux.setResponses([fauxAssistantMessage('one'), fauxAssistantMessage('two')]);
    try {
      await registry.create(dir, { provider: faux.provider.id, id: 'chat' }, id);
      const { turnId } = await registry.prompt(id, 'first', plainInput('one').input);
      await completed.promise;
      completed = Promise.withResolvers<undefined>();
      // A rewind reopens the session; a prompt sent meanwhile (as after a `resources/reload`
      // that reopens it) waits for the reopened session instead of finding none.
      const rewound = registry.rewind(id, turnId, 'branch');
      const prompted = registry.prompt(id, 'second', plainInput('two').input);
      await rewound;
      const { turnId: second } = await prompted;
      expect(second).not.toBe(turnId);
      await completed.promise;
    } finally {
      await registry.closeAll();
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
