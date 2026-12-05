// T27 without a live session: the compaction threshold, what a compaction gives back and its
// limits, the circuit breaker, the summary prompt and the context usage by category.
import path from 'node:path';
import os from 'node:os';

import {
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from '@earendil-works/pi-coding-agent';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PROFILE } from '../tools/profile.js';
import { selectedInputProjection } from '../runtime/selected-input-context.js';
import { INPUT_ENTRY } from '../runtime/input.js';
import { SessionCompaction } from './compaction.js';
import {
  autoCompactThreshold,
  effectiveWindow,
  piReserveTokens,
  shouldAutoCompact,
} from './compaction-threshold.js';
import {
  ContextUsageTracker,
  estimateCategories,
  totalOf,
  withReportedTotal,
  type UsageLimits,
} from './context-usage.js';
import { fileLists, SUMMARY_HEADINGS, summaryPrompt } from './prompts/compaction.js';
import {
  invokedSkills,
  recentFiles,
  RESTORE_LIMITS,
  restoreSections,
  readRestoreSources,
  SKILL_ENTRY,
  type RestoreSources,
} from './reinjection.js';
import { REMINDER_ENTRY, reminderMessage, Reminders } from './reminders.js';
import { SessionMemory } from './session-memory.js';
import { estimateTokens, truncateToTokens } from './tokens.js';

const same = (tool: string): string => tool;

describe('automatic compaction threshold', () => {
  const model = { contextWindow: 200_000, maxOutput: 32_000 };

  it('is W − min(O, 20K) − 13K and triggers at the threshold, not one token below', () => {
    const threshold = autoCompactThreshold(model);
    expect(threshold).toBe(200_000 - 20_000 - 13_000);
    expect(shouldAutoCompact(threshold, threshold)).toBe(true);
    expect(shouldAutoCompact(threshold - 1, threshold)).toBe(false);
    expect(autoCompactThreshold({ contextWindow: 32_000, maxOutput: 4096 })).toBe(14_904);
  });

  it('takes the smaller of the model window and the automatic compaction window', () => {
    const capped = { ...model, contextWindow: 1_000_000, autoCompactWindow: 300_000 };
    expect(effectiveWindow(capped)).toBe(300_000);
    expect(autoCompactThreshold(capped)).toBe(300_000 - 20_000 - 13_000);
    expect(effectiveWindow({ ...model, autoCompactWindow: 500_000 })).toBe(200_000);
    // A per-model window setting (T29) replaces the model's window.
    expect(effectiveWindow({ ...model, contextWindowOverride: 150_000 })).toBe(150_000);
  });

  it("gives Pi a reserve whose `>` check is the threshold's `>=`", () => {
    const window = 1_000_000;
    const threshold = autoCompactThreshold({
      ...model,
      contextWindow: window,
      autoCompactWindow: 300_000,
    });
    const reserve = piReserveTokens(window, threshold);
    const piCompacts = (tokens: number) => tokens > window - reserve;
    expect(piCompacts(threshold)).toBe(true);
    expect(piCompacts(threshold - 1)).toBe(false);
    expect(piReserveTokens(100, 500)).toBe(0);
  });
});

describe('restore after compaction', () => {
  const big = (tokens: number, fill = 'x') => fill.repeat(tokens * 4);
  const sources = (over: Partial<RestoreSources> = {}): RestoreSources => ({
    memory: [],
    plan: undefined,
    todos: [],
    skills: [],
    files: [],
    readFile: () => Promise.resolve({ kind: 'unreadable' }),
    ...over,
  });

  const restore = async (input: RestoreSources, available = Infinity) =>
    restoreSections(await readRestoreSources(input, available), available);

  it('fits the three 60,000-character files into the room left by the full 32K request', async () => {
    const threshold = autoCompactThreshold({ contextWindow: 32_000, maxOutput: 4096 });
    const files = ['file-1.txt', 'file-2.txt', 'file-3.txt'];
    const fixed = [
      { role: 'compactionSummary', summary: 'A pending test failed. '.repeat(160) },
      { role: 'user', content: 'Keep the current work. '.repeat(640) },
    ];
    const loadout = {
      system: 'Frozen rules. '.repeat(500),
      tools: [
        { name: 'Read', description: 'Read the current project. '.repeat(80), parameters: {} },
      ],
    };
    const pending = {
      key: 'task:1',
      type: 'backgroundTask',
      source: 'test',
      text: '待核查。'.repeat(250),
    } as const;
    const projected = (sections: Parameters<typeof reminderMessage>[0]) => {
      const message = reminderMessage([...sections, pending]);
      return totalOf(
        estimateCategories([...fixed, { role: 'custom', ...message }], new Set(), loadout),
      );
    };
    const available = threshold - 1 - projected([]);
    const sections = await restore(
      sources({
        files,
        readFile: () => Promise.resolve({ kind: 'text', text: 'x'.repeat(60_000) }),
      }),
      available,
    );
    expect(projected(sections)).toBeLessThan(threshold);
    for (const file of files) expect(reminderMessage(sections).content).toContain(file);
  });

  it('limits each skill to 5K tokens and all of them to 25K, most recent first', async () => {
    const skills = Array.from({ length: 7 }, (_, n) => ({
      name: `skill-${String(n)}`,
      content: big(6_000, String(n)),
    }));
    const sections = await restore(sources({ skills }));
    const restored = sections.filter((s) => s.category === 'skills');
    expect(restored.length).toBeGreaterThan(0);
    for (const s of restored)
      expect(estimateTokens(s.text)).toBeLessThanOrEqual(RESTORE_LIMITS.skill);
    const total = restored.reduce((sum, s) => sum + estimateTokens(s.text), 0);
    expect(total).toBeLessThanOrEqual(RESTORE_LIMITS.skillsTotal);
    expect(restored[0]?.source).toBe('skill-0');
    expect(restored[0]?.text).toContain('more tokens left out');
  });

  it('gives back at most 5 recent files within 50K tokens; the rest only by path', async () => {
    const files = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'];
    const content: Record<string, string> = {
      f1: 'one',
      f2: big(19_000),
      f3: big(19_000),
      f4: big(19_000),
      f5: 'five',
      f6: 'six',
    };
    const read: string[] = [];
    const sections = await restore(
      sources({
        files,
        readFile: (file, maxChars) => {
          read.push(file);
          const text = content[file] ?? '';
          return Promise.resolve(
            text.length > maxChars ? { kind: 'tooLong' } : { kind: 'text', text },
          );
        },
      }),
    );
    expect(read).toEqual(['f1', 'f2', 'f3', 'f4', 'f5']);
    const restored = sections.filter((s) => s.key.startsWith('restore:file:'));
    expect(restored.map((s) => s.source)).toEqual(['f1', 'f2', 'f3', 'f5']);
    const total = restored.reduce((sum, s) => sum + estimateTokens(s.text), 0);
    expect(total).toBeLessThanOrEqual(RESTORE_LIMITS.filesTotal);
    expect(sections.find((s) => s.key === 'restore:omitted')?.text).toContain('- f4');
    // A file over the per-file limit is named only.
    const huge = await restore(
      sources({
        files: ['huge'],
        readFile: () => Promise.resolve({ kind: 'tooLong' }),
      }),
    );
    expect(huge.find((s) => s.key === 'restore:omitted')?.text).toContain('- huge');
  });

  it('reads invoked skills and recent files from the branch', () => {
    const manager = SessionManager.inMemory('/w');
    manager.appendCustomEntry(SKILL_ENTRY, { name: 'lint', content: 'old body' });
    manager.appendCustomEntry(SKILL_ENTRY, { name: 'test', content: 'test body' });
    manager.appendCustomEntry(SKILL_ENTRY, { name: 'lint', content: 'new body' });
    expect(invokedSkills(manager.getBranch())).toEqual([
      { name: 'lint', content: 'new body' },
      { name: 'test', content: 'test body' },
    ]);
    const call = (name: string, path: string, id: string) =>
      ({ type: 'toolCall', id, name, arguments: { path } }) as const;
    const reply: AssistantMessage = {
      role: 'assistant',
      content: [
        call('Read', 'a.txt', '1'),
        call('Edit', './b.txt', '2'),
        call('Read', '/w/a.txt', '3'),
      ],
      api: 'anthropic-messages',
      provider: 'mock',
      model: 'mock-model',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 0,
    };
    manager.appendMessage(reply);
    expect(recentFiles(manager.getBranch(), same, '/w')).toEqual(['/w/a.txt', './b.txt']);
  });

  it('truncates to the limit with its note', () => {
    const { text, truncated } = truncateToTokens(big(100), 10, (n) => `[${String(n)} left]`);
    expect(truncated).toBe(true);
    expect(estimateTokens(text)).toBeLessThanOrEqual(10);
  });

  it('keeps a warning when a narrow restore cannot fit a whole dispatch receipt', async () => {
    const deliveries = ['Core observed the dispatch. ' + 'a'.repeat(240)];
    const sections = await restore(sources({ deliveries }), 24);
    expect(sections.map((part) => part.text).join('\n')).toContain(
      'Check earlier dispatch receipts before repeating an operation.',
    );
    expect(sections.find((part) => part.text.includes('aaaa'))).toBeUndefined();
    const full = await restore(sources({ deliveries }), 240);
    expect(full.some((part) => part.text === deliveries[0])).toBe(true);
    expect(full.some((part) => part.text.startsWith('Check earlier dispatch'))).toBe(false);
  });

  it('reserves critical snippets and authorized references before large bodies, reproducibly', async () => {
    const content = await readRestoreSources(
      sources({
        status: 'Current permission mode: plan.\nEarlier tool error receipt: Bash (call-test).',
        memory: [
          {
            key: 'memory:rules',
            type: 'contextRestore',
            source: 'rules/测试.md',
            text: 'Source: rules/测试.md\nKeep the local test fixture.\n' + big(6000),
            category: 'memory',
          },
        ],
        plan: {
          entryId: 'plan-record',
          toolCallId: 'plan-call',
          mode: 'acceptEdits',
          plan: 'Plan step 🔍。' + big(6000),
        },
        todos: [
          { status: 'completed', content: big(3000) },
          { status: 'inProgress', content: 'Rerun the failing unit.' },
        ],
        skills: [{ name: 'lint', content: big(6500) }],
        notes: ['candidate'],
        readNote: () => Promise.resolve(big(4000)),
        files: ['oversize.ts', 'private.txt'],
        readFile: (name) =>
          Promise.resolve(name === 'private.txt' ? { kind: 'unreadable' } : { kind: 'tooLong' }),
      }),
      700,
    );
    const sections = restoreSections(content, 700);
    const text = reminderMessage(sections).content;
    expect(sections).toEqual(restoreSections(content, 700));
    for (const fact of [
      'plan.',
      'call-test',
      'plan-record',
      'Plan step 🔍。',
      'Rerun the failing unit.',
      'Keep the local test fixture.',
      'Skill: lint',
      'Auto memory note: candidate',
      '- oversize.ts',
    ])
      expect(text).toContain(fact);
    expect(text).not.toContain('private.txt');
    expect(sections.map((s) => s.key)).toEqual([
      'restore:intro',
      'memory:rules',
      'restore:plan',
      'restore:todos',
      'restore:skill:lint',
      'restore:note:candidate',
      'restore:omitted',
    ]);
    for (const tokens of [0, 1, 2, 7, 15, 25, 64, 96, 300, 700, 4000, 10000, 25000]) {
      const fitted = restoreSections(content, tokens);
      const chars = fitted.reduce((sum, item) => sum + 2 + item.text.length, 0);
      expect(Math.ceil(chars / 4)).toBeLessThanOrEqual(tokens);
      expect(fitted.every((item) => item.text.isWellFormed())).toBe(true);
    }
    expect(truncateToTokens(big(100), 2, () => '[too long to fit]').text).toBe('');
  });
});

describe('summary prompt', () => {
  it('has the fixed sections and carries the focus and the hook instructions as written', () => {
    const prompt = summaryPrompt({
      transcript: '[User]: hi',
      previousSummary: 'Earlier.',
      focus: 'Keep the API decisions.',
      hookInstructions: 'Mention the ticket.',
    });
    for (const heading of SUMMARY_HEADINGS) expect(prompt).toContain(`## ${heading}`);
    expect(prompt).toContain('Focus requested by the user: Keep the API decisions.');
    expect(prompt).toContain('Instructions from PreCompact hooks: Mention the ticket.');
    expect(prompt).toContain('<previous-summary>\nEarlier.\n</previous-summary>');
    expect(fileLists([], [])).toBe('');
    expect(fileLists(['a'], ['b'])).toContain(
      'Files with successful writes or edits in the summarized part:\n- b',
    );
  });
});

describe('circuit breaker', () => {
  function compaction(threshold = 1000, system = '') {
    const manager = SessionManager.inMemory('/w');
    const reminders = new Reminders();
    const published: unknown[] = [];
    let applied = 0;
    const session = {
      model: { contextWindow: threshold + 33_000, maxTokens: 20_000, provider: 'p', id: 'm' },
      settingsManager: {
        applyOverrides: () => {
          applied++;
        },
      },
    };
    const memory = new SessionMemory(manager, '/w', DEFAULT_PROFILE, undefined, same, reminders);
    const log = vi.fn<(line: string) => void>();
    const tracker: ContextUsageTracker = new ContextUsageTracker({
      sink: {
        event: (_m, payload) => published.push(payload),
        delta: () => undefined,
        replaceable: () => undefined,
      },
      limits: (): UsageLimits => breaker.limits(),
      mcpTools: () => new Set(),
      messages: () => manager.buildSessionProjection().messages,
      system: () => system,
      tools: () => [],
    });
    const breaker: SessionCompaction = new SessionCompaction({
      sessionId: 's',
      manager,
      cwd: '/w',
      session: () => session as never,
      reminders,
      memory,
      canonical: same,
      usage: (): ContextUsageTracker => tracker,
      bridge: undefined,
      io: undefined,
      hooks: undefined,
      appended: () => undefined,
      log,
    });
    return { breaker, manager, memory, reminders, tracker, log, published, applied: () => applied };
  }
  const failed = { reason: 'threshold', aborted: false };

  async function restoreEvent(breaker: SessionCompaction) {
    let handle: ((event: unknown) => Promise<void>) | undefined;
    await breaker.extension({
      on: (name: string, cb: (e: unknown) => Promise<void>) => {
        if (name === 'session_compact') handle = cb;
      },
    } as unknown as ExtensionAPI);
    const onCompact = handle;
    if (!onCompact) throw new Error('Expected the session_compact handler');
    return () => onCompact({ reason: 'threshold', compactionEntry: { summary: 'Summary.' } });
  }

  it('takes a reminder arriving during a Core read once, before spending the remaining budget', async () => {
    const { breaker, manager, memory, reminders, tracker } = compaction(800, 's'.repeat(400));
    const user = manager.appendMessage({ role: 'user', content: 'Saved tail.', timestamp: 1 });
    manager.appendCompaction('Old result failed.', user, 5000);
    manager.appendCustomEntry(SKILL_ENTRY, { name: 'skill', content: 'x'.repeat(4000) });
    const run = await restoreEvent(breaker);
    const started = Promise.withResolvers<boolean>();
    const release = Promise.withResolvers<boolean>();
    vi.spyOn(memory, 'restore').mockImplementation(async () => {
      started.resolve(true);
      await release.promise;
      return [];
    });
    const job = run();
    await started.promise;
    const acknowledged = vi.fn<() => void>();
    const late = 'Late result 执行中。'.repeat(85);
    reminders.enqueue(
      'task:late',
      { type: 'backgroundTask', source: 'test', text: late },
      acknowledged,
    );
    release.resolve(true);
    await job;
    expect(acknowledged).toHaveBeenCalledOnce();
    expect(reminders.take()).toBeUndefined();
    const last = manager.getBranch().at(-1);
    expect(last?.type === 'custom_message' && last.content).toContain(late);
    expect(last?.type === 'custom_message' && last.content).toContain('Skill: skill');
    expect(tracker.estimate().tokens).toBeLessThan(800);
  });

  it.each([50, 0, -300])(
    'keeps mandatory notices and omits repeated restore I/O at threshold %i',
    async (threshold) => {
      const { breaker, manager, memory, reminders, log } = compaction(threshold, 's'.repeat(600));
      const read = vi.spyOn(memory, 'restore');
      reminders.enqueue('task', { type: 'backgroundTask', source: 'test', text: 'Run failed.' });
      const run = await restoreEvent(breaker);
      await run();
      await run();
      expect(read).not.toHaveBeenCalled();
      const delivered = manager.getBranch().filter((e) => e.type === 'custom_message');
      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.content).toBe('[PiArc reminder]\n\nRun failed.');
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('continue from the retained summary'),
      );
    },
  );

  it('adds a legacy history notice without rewriting or repeating the saved summary', async () => {
    const { breaker, manager, reminders } = compaction();
    const id = manager.appendMessage({ role: 'user', content: 'Continue.', timestamp: 1 });
    const savedSummary = 'Saved summary with a claimed edit to unknown.txt.';
    manager.appendCompaction(savedSummary, id, 10, { modifiedFiles: ['unknown.txt'] });
    let beforeStart: (() => void) | undefined;
    await breaker.extension({
      on: (event: string, handler: () => void) => {
        if (event === 'before_agent_start') beforeStart = handler;
      },
    } as unknown as ExtensionAPI);
    expect(beforeStart).toBeDefined();
    beforeStart?.();
    const reminder = reminders.take();
    expect(reminder?.content).toContain('Earlier notes may report attempted file operations');
    expect(reminder?.content).toContain(
      'Some file operations in this history lack a matching success result.',
    );
    expect(reminder?.content).not.toContain('unknown.txt');
    expect(manager.buildSessionProjection().messages[0]).toMatchObject({
      role: 'compactionSummary',
      summary: savedSummary,
    });
    if (reminder === undefined) throw new Error('Expected a legacy history notice');
    manager.appendCustomMessageEntry(
      reminder.customType,
      reminder.content,
      false,
      reminder.details,
    );
    beforeStart?.();
    expect(reminders.take()).toBeUndefined();
  });

  it('stops after three failed automatic compactions in a row and a manual one resets it', () => {
    const { breaker, published, applied } = compaction();
    breaker.ended(failed);
    breaker.ended(failed);
    expect(breaker.limits().autoCompact).toBe('on');
    breaker.ended(failed);
    expect(breaker.takeNote()).toEqual({ stopped: 'failed' });
    expect(breaker.limits()).toMatchObject({
      autoCompact: 'stopped',
      autoCompactStopped: 'failed',
    });
    expect(published).toHaveLength(1);
    expect(applied()).toBe(3);
    // A cancelled compaction (a PreCompact block) does not count; a manual success resets.
    breaker.ended({ reason: 'manual', aborted: false, result: {} });
    expect(breaker.limits().autoCompact).toBe('on');
    expect(published).toHaveLength(2);
  });

  it('an effective automatic compaction clears the count; a hook cancel does not count', () => {
    const { breaker } = compaction();
    breaker.ended(failed);
    breaker.ended(failed);
    breaker.ended({ reason: 'threshold', aborted: true });
    breaker.ended({ reason: 'threshold', aborted: false, result: {} });
    breaker.ended(failed);
    breaker.ended(failed);
    expect(breaker.limits().autoCompact).toBe('on');
  });
});

describe('context usage', () => {
  const tools = [
    { name: 'Read', description: 'Reads a file.', parameters: { type: 'object' } },
    { name: 'srv_query', description: 'An MCP tool.', parameters: { type: 'object' } },
  ];
  const memory = reminderMessage([
    {
      key: 'memory:a',
      type: 'memoryLazyLoad',
      source: 'a',
      text: 'm'.repeat(400),
      category: 'memory',
    },
    { key: 'todo', type: 'todoStale', source: 'TodoWrite', text: 't'.repeat(40) },
  ]);
  const messages = [
    { role: 'system', content: 'ignored', toolsAdded: tools },
    { role: 'user', content: 'u'.repeat(400) },
    { role: 'toolResult', content: [{ type: 'text', text: 'r'.repeat(800) }] },
    {
      role: 'custom',
      customType: REMINDER_ENTRY,
      content: memory.content,
      details: memory.details,
    },
  ];
  const system = `<identity>\nI\n</identity>\n\n<project_context>\n${'p'.repeat(400)}\n</project_context>`;

  it('splits the frozen system prompt, the tools, the messages and the reminders', () => {
    const categories = estimateCategories(messages, new Set(['srv_query']), { system });
    // The project context section (437 characters) and the memory reminder (400).
    expect(categories.memory).toBe(Math.ceil((437 + 400) / 4));
    // The rest of the system text; the transcript's own system content is not what is sent.
    expect(categories.systemPrompt).toBe(Math.ceil(26 / 4));
    const [read, mcp] = tools.map((tool) => JSON.stringify(tool).length);
    expect(categories.tools).toBe(Math.ceil((read ?? 0) / 4));
    expect(categories.mcpTools).toBe(Math.ceil((mcp ?? 0) / 4));
    expect(categories.toolResults).toBe(200);
    // The user message, the task list reminder and the reminder message's marker.
    expect(categories.conversation).toBe(Math.ceil((400 + 40 + 20) / 4));
    expect(categories.unclassified).toBe(0);
  });

  it("takes the provider's count as the total: the rest is unclassified, more is scaled down", () => {
    const estimate = estimateCategories(messages, new Set(), { system });
    const sum = totalOf(estimate);
    const larger = withReportedTotal(estimate, sum + 123);
    expect(larger.unclassified).toBe(123);
    expect(totalOf(larger)).toBe(sum + 123);
    const smaller = withReportedTotal(estimate, 50);
    expect(totalOf(smaller)).toBe(50);
    expect(smaller.unclassified).toBe(0);
  });
});

describe('context usage of a reopened session', () => {
  const limits: UsageLimits = {
    contextWindow: 200_000,
    autoCompactThreshold: 167_000,
    autoCompact: 'on',
  };
  const tools = [{ name: 'Read', description: 'Reads a file.', parameters: { type: 'object' } }];
  const reply = (input: number, stopReason = 'stop', cacheRead = 0) => ({
    role: 'assistant',
    content: [{ type: 'text', text: 'a'.repeat(40) }],
    usage: { input, output: 10, cacheRead, cacheWrite: 0 },
    stopReason,
  });
  const before = [
    { role: 'system', content: 'ignored', toolsAdded: tools },
    { role: 'user', content: 'u'.repeat(400) },
  ];
  const tracker = (messages: readonly unknown[], published: unknown[] = []) =>
    new ContextUsageTracker({
      sink: {
        event: (_m, payload) => published.push(payload),
        delta: () => undefined,
        replaceable: () => undefined,
      },
      limits: () => limits,
      mcpTools: () => new Set(),
      messages: () => messages,
      system: () => undefined,
      tools: () => [],
    });

  it("shows the branch's last reported input over the estimate of the request it answered", () => {
    const messages = [
      ...before,
      reply(1200, 'toolUse', 300),
      { role: 'toolResult', content: [{ type: 'text', text: 'r'.repeat(800) }] },
      // An interrupted turn: a failed reply and the Harness Kit's marker report nothing.
      { role: 'user', content: 'next' },
      reply(5000, 'error'),
      reply(0, 'stop'),
    ];
    const published: unknown[] = [];
    const usage = tracker(messages, published).current();
    expect(usage.source).toBe('provider');
    expect(usage.tokens).toBe(1500);
    expect(totalOf(usage.categories)).toBe(1500);
    // The categories are those of the messages before that reply: no tool results yet.
    expect(usage.categories.toolResults).toBe(0);
    expect(usage).toMatchObject({ contextWindow: 200_000, autoCompactThreshold: 167_000 });
    // Reading it publishes nothing: `session/usage` stays for responses and compactions.
    expect(published).toEqual([]);
  });

  it('estimates the context when no reply on the branch reported its input', () => {
    const usage = tracker(before).current();
    expect(usage.source).toBe('estimate');
    expect(usage.categories).toEqual(estimateCategories(before, new Set(), { tools }));
  });

  it('charges a retained selected reference once and only on its own branch after compaction', () => {
    const manager = SessionManager.inMemory('/w');
    const project = selectedInputProjection();
    const estimate = () =>
      tracker(project(manager.buildSessionProjection().messages, manager)).estimate();
    const root = manager.appendMessage({ role: 'user', content: 'Initial.', timestamp: 1 });
    manager.appendCustomEntry(INPUT_ENTRY, {
      referenceContext: 'history.ts\n' + '甲'.repeat(4000),
    });
    const kept = manager.appendMessage({
      role: 'user',
      content: 'Follow the selected reference.',
      timestamp: 2,
    });
    const before = estimate();
    expect(before.categories.skills).toBe(Math.ceil(('history.ts\n'.length + 4000) / 4));
    manager.appendCompaction('Handover.', kept, 3000);
    expect(estimate().categories.skills).toBe(before.categories.skills);
    expect(estimate().categories.skills).toBe(before.categories.skills);
    manager.branch(root);
    manager.appendMessage({
      role: 'user',
      content: 'Follow the selected reference.',
      timestamp: 2,
    });
    expect(estimate().categories.skills).toBe(0);
  });
});

describe('session settings overrides', () => {
  it("survive Pi's settings reload because they are applied before every run", async () => {
    const dir = path.join(os.tmpdir(), `piarc-t27-settings-${String(process.pid)}`);
    const settings = SettingsManager.create(dir, dir, { projectTrusted: false });
    // What T14 did: an override before the session's resources load is lost on reload.
    settings.applyOverrides({ retry: { provider: { maxRetries: 0 } } });
    await settings.reload();
    expect(settings.getSettings().retry).toBeUndefined();
    const model = { contextWindow: 32_000, maxTokens: 4096, provider: 'p', id: 'm' };
    const manager = SessionManager.inMemory('/w');
    const reminders = new Reminders();
    const compaction: SessionCompaction = new SessionCompaction({
      sessionId: 's',
      manager,
      cwd: '/w',
      session: () => ({ model, settingsManager: settings }) as never,
      reminders,
      memory: new SessionMemory(manager, '/w', DEFAULT_PROFILE, undefined, same, reminders),
      canonical: same,
      usage: () => {
        throw new Error('not used');
      },
      bridge: undefined,
      io: undefined,
      hooks: undefined,
      appended: () => undefined,
      log: () => undefined,
    });
    compaction.apply();
    const applied = settings.getCompactionSettings(model);
    expect(settings.getProviderRetrySettings().maxRetries).toBe(0);
    expect(applied.enabled).toBe(true);
    // Pi compacts when tokens > window − reserve: exactly from the threshold 14,904.
    expect(32_000 - applied.reserveTokens).toBe(14_904 - 1);
  });

  it('reserve the unreported tail a model is measured to undercount (ADR-0147)', () => {
    const dir = path.join(os.tmpdir(), `piarc-h-tokens-${String(process.pid)}`);
    const settings = SettingsManager.create(dir, dir, { projectTrusted: false });
    const model = { contextWindow: 32_000, maxTokens: 4096, provider: 'p', id: 'm' };
    // A response reported its input; a 8,000-character tool result came after it.
    const messages = [
      { role: 'assistant', content: [], usage: { totalTokens: 5_000 }, stopReason: 'toolUse' },
      { role: 'toolResult', content: [{ type: 'text', text: 'x'.repeat(8_000) }] },
    ];
    let ratio = 1;
    const manager = SessionManager.inMemory('/w');
    const reminders = new Reminders();
    const compaction = new SessionCompaction({
      sessionId: 's',
      manager,
      cwd: '/w',
      session: () => ({ model, settingsManager: settings, messages }) as never,
      reminders,
      memory: new SessionMemory(manager, '/w', DEFAULT_PROFILE, undefined, same, reminders),
      canonical: same,
      usage: () => {
        throw new Error('not used');
      },
      bridge: undefined,
      io: undefined,
      hooks: undefined,
      appended: () => undefined,
      log: () => undefined,
      tokenRatio: () => ratio,
    });
    compaction.apply();
    const plain = settings.getCompactionSettings(model).reserveTokens;
    // The model counts 1.5 times the estimate: the 2,000 estimated tail tokens fall 1,000 short.
    ratio = 1.5;
    compaction.apply();
    expect(settings.getCompactionSettings(model).reserveTokens).toBe(plain + 1_000);
    // A model counting fewer tokens than estimated keeps the plain threshold.
    ratio = 0.8;
    compaction.apply();
    expect(settings.getCompactionSettings(model).reserveTokens).toBe(plain);
  });
});
