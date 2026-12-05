// Space control (design addendum B2.5): who may give a Space back to the agent.
import { describe, expect, it } from 'vitest';

import { agentHolds, AgentSpaces, SpaceError, type SpaceCaller } from './agent-spaces.js';
import type { AgentModel, Space } from './service.js';
import type { BrowserTab } from './tab.js';

function fixture() {
  const spaces: Space[] = [
    { id: 'user', name: 'My tabs', kind: 'user', ownership: 'user', running: false },
  ];
  const tabs: BrowserTab[] = [];
  const model = {
    sessionId: 's',
    workspace: '/w',
    partition: 'p',
    spaces,
    tabs,
    active: () => undefined,
    isolate: (space: string) => Promise.resolve(space),
    newTab: (space: string, url: string) => {
      const openedBy = space === 'user' ? 'user' : 'agent';
      const tab = {
        id: `t${String(tabs.length + 1)}`,
        space,
        url,
        title: '',
        openedBy,
      } as BrowserTab;
      tabs.push(tab);
      return tab;
    },
    closeTab: () => undefined,
    select: () => undefined,
    contents: () => ({}),
    changed: () => undefined,
    watch: () => () => undefined,
  } as unknown as AgentModel;
  const spacesOf = new AgentSpaces({
    model: () => Promise.resolve(model),
  });
  const caller = (): SpaceCaller => ({ sessionId: 's', touched: new Set() });
  return { spaces: spacesOf, model, caller };
}

async function refusal(promise: Promise<unknown>): Promise<SpaceError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SpaceError) return error;
    throw error;
  }
  throw new Error('expected a SpaceError');
}

describe('taking a Space back (B2.5.2, B2.5.3)', () => {
  it('leaves a Space the user took over with the user until they hand it back', async () => {
    const { spaces, model, caller } = fixture();
    const { id } = await spaces.create(caller(), 'checkout');
    await spaces.userTakeOver('s', 'agent-1');
    const error = await refusal(spaces.takeOver(caller(), id));
    expect(error.code).toBe('EGO_TASK_SPACE_USER_IN_CONTROL');
    expect(error.reason).toBe('manual_takeover');
    expect(model.spaces.find((s) => s.id === 'agent-1')?.ownership).toBe('agentDelegatedToUser');

    expect(await spaces.userHandBack('s', 'agent-1')).toBe(false);
    expect(model.spaces.find((s) => s.id === 'agent-1')?.ownership).toBe('agent');
  });

  it('ignores stale or repeated returns and keeps a failed notification retryable', async () => {
    const { spaces, caller, model } = fixture();
    const { id } = await spaces.create(caller(), 'checkout');
    await spaces.handOff(caller(), id, 'Review receipt');
    const ticket = model.spaces[1]?.requestId;
    expect(ticket).toBeDefined();
    let wakes = 0;
    const wake = () => {
      wakes += 1;
      return Promise.resolve();
    };
    expect(await spaces.userHandBack('s', 'agent-1', wake, 'old')).toBe(false);
    await expect(
      spaces.userHandBack('s', 'agent-1', () => Promise.reject(new Error('offline')), ticket),
    ).rejects.toThrow('offline');
    expect(model.spaces[1]?.handOff).toBe('Review receipt');
    await Promise.all([
      spaces.userHandBack('s', 'agent-1', wake, ticket),
      spaces.userHandBack('s', 'agent-1', wake, ticket),
    ]);
    expect(wakes).toBe(1);
    await spaces.handOff(caller(), id, 'Review again');
    await spaces.cancelRequest('s', 'agent-1', model.spaces[1]?.requestId);
    expect((await spaces.list(caller())).some((s) => s.id === id)).toBe(false);
  });

  it('reserves distinct spaces for sibling workers with the same role and goal', async () => {
    const { spaces, caller } = fixture();
    const first = { ...caller(), executor: 'child-a', agentType: 'test' };
    const second = { ...caller(), executor: 'child-b', agentType: 'test' };
    const a = await spaces.create(first, 'checkout');
    const b = await spaces.create(second, 'checkout');
    expect(a.id).not.toBe(b.id);
    expect((await spaces.list(second)).some((s) => s.id === a.id)).toBe(false);
    expect((await refusal(spaces.setState(second, a.id, 'typing'))).code).toBe(
      'EGO_TASK_SPACE_NOT_FOUND',
    );
  });

  it('lets the agent resume a Space it handed off', async () => {
    const { spaces, model, caller } = fixture();
    const { id } = await spaces.create(caller(), 'login');
    await spaces.handOff(caller(), id, 'Sign in please');
    const error = await refusal(spaces.setState(caller(), id, 'typing'));
    expect(error.reason).toBe('handoff');
    expect((await refusal(spaces.takeOver(caller(), id))).reason).toBe('handoff');
    await spaces.userHandBack('s', 'agent-1');
    await spaces.takeOver(caller(), id);
    const space = model.spaces.find((s) => s.id === 'agent-1');
    expect(space?.ownership).toBe('agent');
    expect(space?.handOff).toBeUndefined();
  });
});

describe('explaining a Space that is gone', () => {
  it('says the subagent that opened it finished, and keeps the reason for later calls', async () => {
    const { spaces, caller } = fixture();
    const worker = { ...caller(), executor: 'child-a', agentType: 'Explore' };
    const { id } = await spaces.create(worker, 'layout');
    // The parent does not see a running worker's Space, and hears why.
    expect(await spaces.explain(caller(), id)).toMatch(/another agent/);
    await spaces.retire('s', 'child-a');
    expect(await spaces.explain(caller(), id)).toMatch(/subagent that opened it finished/);
    const error = await refusal(spaces.setState(caller(), id, 'typing'));
    expect(error.code).toBe('EGO_TASK_SPACE_NOT_FOUND');
    expect(error.message).toMatch(/subagent that opened it finished/);
  });

  it('tells a closed Space from one whose last tab was closed, and from an unknown id', async () => {
    const { spaces, model, caller } = fixture();
    const closed = await spaces.create(caller(), 'one');
    await spaces.close(caller(), closed.id);
    expect(await spaces.explain(caller(), closed.id)).toMatch(/was closed earlier/);

    const emptied = await spaces.create(caller(), 'two');
    (model.tabs as BrowserTab[]).splice(0, model.tabs.length);
    spaces.closeEmpty(model, `agent-${String(emptied.id)}`);
    expect(await spaces.explain(caller(), emptied.id)).toMatch(/last tab was closed/);

    expect(await spaces.explain(caller(), 99)).toMatch(/no task space 99/);
    const live = await spaces.create(caller(), 'three');
    expect(await spaces.explain(caller(), live.id)).toBeUndefined();

    spaces.forget('s');
    expect(await spaces.explain(caller(), closed.id)).toMatch(/no task space/);
  });
});

describe('agentHolds (B1.3.2)', () => {
  it('is true for an agent Space the agent controls, running or between calls', () => {
    expect(agentHolds({ kind: 'agent', ownership: 'agent' })).toBe(true);
    expect(agentHolds({ kind: 'agent', ownership: 'agentDelegatedToUser' })).toBe(false);
    expect(agentHolds({ kind: 'agent', ownership: 'user' })).toBe(false);
    expect(agentHolds({ kind: 'user', ownership: 'user' })).toBe(false);
    expect(agentHolds(undefined)).toBe(false);
  });
});

describe('sharing a tab with the agent (B2.3.4)', () => {
  it('moves the user’s tab into a Space the agent can claim, keeping it the user’s', async () => {
    const { spaces, model, caller } = fixture();
    const own = model.newTab('user', 'https://example.com/report');
    (own as { title: string }).title = 'Quarterly report';
    expect((await spaces.list(caller())).map((s) => s.name)).toEqual(['My tabs (1)']);

    const shared = await spaces.share('s', own.id);
    expect(shared).toBeDefined();
    expect(own.space).not.toBe('user');
    expect(own.openedBy).toBe('user');
    const listed = (await spaces.list(caller())).find((s) => s.id === shared);
    expect(listed).toMatchObject({
      name: 'Shared: Quarterly report',
      ownership: 'user',
      createdBy: 'user',
      recentTabTitles: ['Quarterly report'],
    });
    // The agent claims it before it works in it, as with a Space it finished.
    await refusal(spaces.setState(caller(), shared ?? 0, 'reading'));
    await spaces.claim(caller(), shared ?? 0);
    expect(model.spaces.find((s) => s.id === own.space)?.ownership).toBe('agent');
  });

  it('shares only the user’s own tabs, within the Space limit', async () => {
    const { spaces, model, caller } = fixture();
    await spaces.create(caller(), 'work');
    const agentTab = model.tabs[0];
    expect(await spaces.share('s', agentTab?.id ?? '')).toBeUndefined();
    for (const name of ['b', 'c', 'd']) await spaces.create(caller(), name);
    const own = model.newTab('user', 'https://example.com/');
    const error = await refusal(spaces.share('s', own.id));
    expect(error.code).toBe('PIARC_LIMIT');
    expect(own.space).toBe('user');
  });
});
