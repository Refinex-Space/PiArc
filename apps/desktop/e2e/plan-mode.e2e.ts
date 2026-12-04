import { chooseTool } from './session-tools.js';
// Plan mode as the user drives it, with the real Core, Agent Host and mock provider: a session
// started in Plan from the new-session page streams like any other turn, and the plan card is
// answered from the card, the panel or the composer. Screenshots go to tmp/evidence/plan-mode/
// with PIARC_EVIDENCE_TASK=plan-mode.
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';

import { expect, focusMain, makeWorkspace, openFolder, startSession, test } from './sessions.js';
import { idle, prefer, requests, send } from './t19.js';

async function shoot(page: Page, info: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: info.outputPath(`${name}.png`) });
}

/** A session in `scenario` whose first reply is in, switched to Plan, asked for a plan. */
async function planSession(
  app: ElectronApplication,
  page: Page,
  workspaces: string,
  name: string,
  scenario: string,
): Promise<void> {
  await prefer(page, { key: 'language', value: 'en' });
  const ws = await makeWorkspace(workspaces, name, { 'README.md': '# parser\n' });
  await openFolder(page, app, ws);
  await startSession(page, 'Hi', scenario);
  await focusMain(app);
  await expect(page.getByTestId('agent-message')).toHaveText(/Ready when you are/u, {
    timeout: 30_000,
  });
  await page.getByTestId('permission-mode').click();
  await page.getByTestId('menu-plan').click();
  await send(page, 'Plan the parser fix');
  await expect(page.locator('[data-approval-card="plan"]')).toHaveCount(1, { timeout: 30_000 });
}

/**
 * The tool results and user text blocks after the last assistant message: Pi sends a steering
 * message as a user message of its own right after the tool results (two adjacent user messages).
 */
function lastUserTurn(body: Record<string, unknown>): { results: string; texts: string[] } {
  const messages = (body.messages ?? []) as { role: string; content: unknown }[];
  const after = messages.slice(messages.findLastIndex((m) => m.role === 'assistant') + 1);
  const blocks = after.flatMap((m): Record<string, unknown>[] =>
    typeof m.content === 'string'
      ? [{ type: 'text', text: m.content }]
      : (m.content as Record<string, unknown>[]),
  );
  return {
    results: blocks
      .filter((b) => b.type === 'tool_result')
      .map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '')))
      .join('\n'),
    texts: blocks.filter((b) => b.type === 'text').map((b) => String(b.text)),
  };
}

/** Selects `quote` in the plan panel's rendered text, as a mouse selection would. */
async function selectInPlan(page: Page, quote: string): Promise<void> {
  // The plan's Markdown renders in a worker: the text may come after the panel opens.
  await expect(page.getByTestId('plan-text')).toContainText(quote);
  await page.getByTestId('plan-text').evaluate((container, text) => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const at = node.textContent?.indexOf(text) ?? -1;
      if (at >= 0) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + text.length);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
        container.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
        return;
      }
    }
    throw new Error(`no text ${text}`);
  }, quote);
}

test('a reply in the composer revises the plan, and comments on the rendered plan go too', async ({
  page,
  app,
  workspaces,
  mock,
}, info) => {
  test.setTimeout(120_000);
  await planSession(app, page, workspaces, 'plan review', 'plan-review');
  const card = page.locator('[data-approval-card="plan"]');
  // Only execution steps appear in the decision card; the full plan lives in the reader.
  await expect(card.getByTestId('plan-stop')).toBeVisible();
  await expect(card.locator('.plan-steps li')).toHaveCount(3);
  await expect(card).toContainText('Run the tests');
  await expect(card).not.toContainText('npm test');
  await expect(page.locator('.conversation .composer-mount')).toHaveAttribute(
    'data-placeholder',
    'Reply to revise the plan',
  );
  // The panel shows the plan rendered: headings and emphasis, no Markdown syntax.
  const panel = page.getByTestId('plan-panel');
  await expect(panel).toHaveAttribute('data-state', 'pending');
  await expect(panel.locator('h1')).toHaveText('Fix the parser bound');
  await expect(panel.locator('strong')).toHaveText('failing test');
  await expect(page.getByTestId('plan-text')).not.toContainText('**');
  await shoot(page, info, 'plan-review-card');

  // The page cannot claim a notification answered the card; only `conversation` is its origin.
  const ids = {
    requestId: (await card.getAttribute('data-request-id')) ?? '',
    sessionId: (await page.getByTestId('conversation').getAttribute('data-session-id')) ?? '',
  };
  const forged = await page.evaluate(
    async ({ requestId, sessionId }) =>
      window.piarc
        .answerApproval({
          requestId,
          sessionId,
          revision: 1,
          connectionEpoch: 1,
          decision: 'deny',
          via: 'notification',
        })
        .then(
          () => 'answered',
          (error: unknown) => (error instanceof Error ? error.message : 'refused'),
        ),
    ids,
  );
  expect(forged).toContain('invalid answer origin');
  await expect(card).toHaveCount(1);

  // Mod+Enter in the composer with a draft queues it; it does not approve the plan.
  await page.getByTestId('composer-input').click();
  await page.keyboard.type('Also keep the old helper.');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('queue-item')).toHaveCount(1);
  await expect(card).toHaveCount(1);
  await expect(page.getByTestId('permission-mode')).toHaveText(/Plan/u);
  await page.getByTestId('queue-item').hover();
  await page.getByTestId('queue-delete').click();
  await expect(page.getByTestId('queue-item')).toHaveCount(0);

  // A reply from the composer: the plan is sent back with it, the message follows the plan.
  await send(page, 'Add the failing test first, as its own file.');
  await expect(page.locator('[data-testid="plan-row"][data-status="declined"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  await expect(page.locator('[data-testid="plan-row"]').last()).toContainText('bound.test.ts', {
    timeout: 30_000,
  });
  const sent = await requests(mock, 'plan-review');
  const reply = lastUserTurn(sent[2]?.body ?? {});
  expect(reply.results).toContain('their message comes right after this result');
  expect(reply.texts.join('\n')).toContain('Add the failing test first, as its own file.');
  const order = await page
    .locator('[data-testid="plan-row"], [data-testid="user-message"]')
    .evaluateAll((rows) =>
      rows.map((row) =>
        row.getAttribute('data-testid') === 'plan-row'
          ? `plan:${row.getAttribute('data-status') ?? ''}`
          : row.textContent,
      ),
    );
  expect(order.slice(-3)).toEqual([
    'plan:declined',
    'Add the failing test first, as its own file.',
    'plan:pending',
  ]);

  // A comment on the rendered plan: select, write, Enter; the card lists it and sends it.
  await expect(page.getByTestId('plan-text')).toContainText('bound.test.ts');
  await selectInPlan(page, 'bound.test.ts');
  const popover = page.getByTestId('plan-comment-popover');
  await expect(popover).toBeVisible();
  // Focused with the mouse, the empty field draws no box of its own: the popover is the field.
  await page.getByTestId('plan-comment-input').click();
  const edge = await page.getByTestId('plan-comment-input').evaluate((field) => {
    const style = getComputedStyle(field);
    return [style.outlineStyle, style.borderTopStyle, style.boxShadow].join(' ');
  });
  expect(edge).toBe('none none none');
  await shoot(page, info, 'plan-comment-popover-empty');
  await page.getByTestId('plan-comment-input').fill('Name it after parse()');
  await shoot(page, info, 'plan-comment-popover');
  await page.getByTestId('plan-comment-input').press('Enter');
  await expect(popover).toHaveCount(0);
  await expect(card.getByTestId('plan-comment')).toHaveCount(1);
  await expect(card.getByTestId('plan-comment')).toContainText('Name it after parse()');
  const marked = await page.evaluate(() => CSS.highlights.get('piarc-plan-comment')?.size ?? 0);
  expect(marked).toBe(1);
  await shoot(page, info, 'plan-comment-marked');
  // Review shots: the dark theme, then Chinese (contrast and overflow of the card and panel).
  await prefer(page, { key: 'appearance.theme', value: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-color-mode', 'dark');
  await shoot(page, info, 'plan-comment-marked-dark');
  await prefer(page, { key: 'language', value: 'zh-CN' });
  await expect(card.getByTestId('plan-approve-auto')).toHaveText(/批准并自动接受编辑/u);
  await shoot(page, info, 'plan-comment-marked-dark-zh');
  await prefer(page, { key: 'language', value: 'en' });
  await prefer(page, { key: 'appearance.theme', value: 'light' });
  await card.getByTestId('plan-send-comments').click();
  await expect(page.locator('[data-testid="plan-row"]').last()).toContainText('for parse()', {
    timeout: 30_000,
  });
  const plan2 =
    '# Fix the parser bound\n\n1. Add the failing test `bound.test.ts`\n2. Fix the off-by-one in `parse()`\n3. Run the tests';
  const at = plan2.indexOf('bound.test.ts');
  const commented = lastUserTurn((await requests(mock, 'plan-review'))[3]?.body ?? {});
  expect(commented.results).toContain(
    `1. On "bound.test.ts" (offsets ${String(at)}-${String(at + 13)}): Name it after parse()`,
  );

  // Approve: the plan runs in Accept edits.
  await card.getByTestId('plan-approve-auto').click();
  await idle(page);
  await expect(page.getByTestId('permission-mode')).toHaveText(/Accept edits/u);
  await expect(page.getByTestId('plan-panel')).toHaveAttribute('data-state', 'approved');
  await shoot(page, info, 'plan-approved');
});

test('stop on the plan card ends the turn and leaves the session in Plan', async ({
  page,
  app,
  workspaces,
}, info) => {
  await planSession(app, page, workspaces, 'plan stop', 'plan-stop');
  const card = page.locator('[data-approval-card="plan"]');
  await card.getByTestId('plan-stop').click();
  await expect(card).toHaveCount(0, { timeout: 10_000 });
  await idle(page);
  await expect(page.locator('[data-testid="plan-row"]').last()).toHaveAttribute(
    'data-status',
    'interrupted',
  );
  await expect(page.getByTestId('permission-mode')).toHaveText(/Plan/u);
  await shoot(page, info, 'plan-stopped');
  await send(page, 'Never mind, keep the helper name.');
  await expect(page.getByTestId('agent-message').last()).toHaveText(/Stopped\. Tell me/u, {
    timeout: 30_000,
  });
});

test('a session started in Plan from the new-session page streams while it plans', async ({
  page,
  app,
  workspaces,
}, info) => {
  await prefer(page, { key: 'language', value: 'en' });
  const ws = await makeWorkspace(workspaces, 'plan live', {});
  await openFolder(page, app, ws);
  await page.getByTestId('home-mode').click();
  await page.getByTestId('menu-plan').click();
  await startSession(page, 'Plan the parser fix', 'plan-live');
  await focusMain(app);
  // The model is still writing: its text, the working row and the stop button are on screen
  // before any plan card.
  await expect(page.getByTestId('conversation')).toContainText('Reading the parser', {
    timeout: 5_000,
  });
  await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'true');
  await expect(page.getByTestId('working-row')).toHaveCount(1);
  await shoot(page, info, 'plan-streaming');
  await expect(page.locator('[data-approval-card="plan"]')).toHaveCount(1, { timeout: 30_000 });
});

test('a second session in a trusted workspace started in Plan streams while it plans', async ({
  page,
  app,
  workspaces,
}) => {
  await prefer(page, { key: 'language', value: 'en' });
  const ws = await makeWorkspace(workspaces, 'plan trusted', { 'README.md': '# parser\n' });
  await openFolder(page, app, ws);
  await startSession(page, 'Say hello', 't18-chat');
  await expect(page.getByTestId('agent-message')).toHaveText(/Done\./u, { timeout: 30_000 });
  await page.getByTestId('new-session').click();
  await expect(page.getByTestId('home')).toBeVisible();
  await chooseTool(page, 'files');
  await page.getByTestId('home-mode').click();
  await page.getByTestId('menu-plan').click();
  await startSession(page, 'Plan the parser fix', 'plan-live', 'none');
  await focusMain(app);
  await expect(page.getByTestId('conversation')).toContainText('Reading the parser', {
    timeout: 5_000,
  });
  await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'true');
  await expect(page.locator('[data-approval-card="plan"]')).toHaveCount(1, { timeout: 30_000 });
});

test('Plan chosen in a conversation: thinking, tool calls and text stream before the card', async ({
  page,
  app,
  workspaces,
}, info) => {
  await prefer(page, { key: 'language', value: 'en' });
  const ws = await makeWorkspace(workspaces, 'plan real', { 'README.md': '# parser\n' });
  await openFolder(page, app, ws);
  await startSession(page, 'Hi', 'plan-real');
  await focusMain(app);
  await expect(page.getByTestId('agent-message')).toHaveText(/Ready when you are/u, {
    timeout: 30_000,
  });
  await page.getByTestId('permission-mode').click();
  await page.getByTestId('menu-plan').click();
  await expect(page.getByTestId('permission-mode')).toHaveText(/Plan/u);
  await page.getByTestId('composer-input').click();
  await page.keyboard.type('Plan the parser fix');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'true', {
    timeout: 5_000,
  });
  await expect(page.getByTestId('working-row')).toHaveCount(1);
  await expect(page.getByTestId('conversation')).toContainText('Let me read the project', {
    timeout: 10_000,
  });
  await shoot(page, info, 'plan-conversation-streaming');
  await expect(page.locator('[data-approval-card="plan"]')).toHaveCount(1, { timeout: 30_000 });
  await shoot(page, info, 'plan-conversation-card');
});

test('a model that only thinks and calls tools while planning still shows its work', async ({
  page,
  app,
  workspaces,
}, info) => {
  await prefer(page, { key: 'language', value: 'en' });
  const ws = await makeWorkspace(workspaces, 'plan silent', { 'README.md': '# parser\n' });
  await openFolder(page, app, ws);
  await startSession(page, 'Hi', 'plan-silent');
  await focusMain(app);
  await expect(page.getByTestId('agent-message')).toHaveText(/Ready when you are/u, {
    timeout: 30_000,
  });
  await page.getByTestId('permission-mode').click();
  await page.getByTestId('menu-plan').click();
  await page.getByTestId('composer-input').click();
  await page.keyboard.type('Plan the parser fix');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'true', {
    timeout: 5_000,
  });
  await page.waitForTimeout(1_500);
  await shoot(page, info, 'plan-silent-thinking');
  await page.waitForTimeout(2_500);
  await shoot(page, info, 'plan-silent-tools');
  await expect(page.locator('[data-approval-card="plan"]')).toHaveCount(1, { timeout: 30_000 });
});

test('a window that missed the start of a running turn still shows it running', async ({
  page,
  app,
  workspaces,
}, info) => {
  await prefer(page, { key: 'language', value: 'en' });
  const ws = await makeWorkspace(workspaces, 'plan reload', { 'README.md': '# parser\n' });
  await openFolder(page, app, ws);
  const id = await startSession(page, 'Hi', 'plan-silent');
  await focusMain(app);
  await expect(page.getByTestId('agent-message')).toHaveText(/Ready when you are/u, {
    timeout: 30_000,
  });
  await page.getByTestId('permission-mode').click();
  await page.getByTestId('menu-plan').click();
  await page.getByTestId('composer-input').click();
  await page.keyboard.type('Plan the parser fix');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'true');
  // The page loads again while the model thinks: it never sees this turn's `turn/started`.
  await page.reload();
  await page
    .locator(`[data-testid="session-row"][data-session-id="${id}"]`)
    .getByTestId('session-title')
    .click();
  await expect(page.getByTestId('conversation')).toHaveAttribute('data-session-id', id);
  await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'true', {
    timeout: 3_000,
  });
  await expect(page.getByTestId('composer-stop')).toBeVisible();
  await expect(page.getByTestId('working-row')).toHaveCount(1);
  await shoot(page, info, 'plan-reload-running');
  await expect(page.locator('[data-approval-card="plan"]')).toHaveCount(1, { timeout: 30_000 });
});

test('a draft session (a tool opened first) started in Plan streams while it plans', async ({
  page,
  app,
  workspaces,
}, info) => {
  await prefer(page, { key: 'language', value: 'en' });
  const ws = await makeWorkspace(workspaces, 'plan draft', { 'README.md': '# parser\n' });
  await openFolder(page, app, ws);
  // A tool opened on the new-session page makes a draft session the message then goes to.
  await chooseTool(page, 'files');
  await expect(page.getByRole('treeitem', { name: 'README.md', exact: true })).toBeVisible();
  await page.getByTestId('home-mode').click();
  await page.getByTestId('menu-plan').click();
  await startSession(page, 'Plan the parser fix', 'plan-live');
  await focusMain(app);
  await expect(page.getByTestId('conversation')).toContainText('Reading the parser', {
    timeout: 5_000,
  });
  await expect(page.getByTestId('composer')).toHaveAttribute('data-running', 'true');
  await expect(page.getByTestId('working-row')).toHaveCount(1);
  await shoot(page, info, 'plan-draft-streaming');
  await expect(page.locator('[data-approval-card="plan"]')).toHaveCount(1, { timeout: 30_000 });
});

test('editing the execution steps returns the exact revision and progress follows successful writes', async ({
  app,
  page,
  workspaces,
  mock,
}, info) => {
  test.setTimeout(120_000);
  await planSession(app, page, workspaces, 'editable checklist', 'planning-lifecycle');
  const card = page.locator('[data-approval-card="plan"]');
  await expect(page.getByTestId('task-card')).toHaveCount(0);
  await expect(card.locator('.plan-steps li')).toHaveCount(3);
  const record = process.env.PIARC_EVIDENCE_TASK === 'interactive-planning';
  if (record) await page.screencast.start({ path: info.outputPath('planning.webm') });
  await prefer(page, { key: 'language', value: 'zh-CN' });
  await expect(card.getByTestId('plan-edit-steps')).toHaveText('编辑步骤');
  await card.locator('.approval-box').screenshot({ path: info.outputPath('review.png') });
  await prefer(page, { key: 'language', value: 'en' });
  await card.getByTestId('plan-edit-steps').click();
  await card.getByLabel('Step 1', { exact: true }).fill('Draft to discard');
  await card.getByRole('button', { name: 'Discard edits' }).click();
  await expect(card).not.toContainText('Draft to discard');
  await card.getByTestId('plan-edit-steps').click();
  await card.getByLabel('Remove step 3').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(card.getByRole('textbox', { name: 'Step 3', exact: true })).toHaveValue('更新说明');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(card.getByRole('textbox')).toHaveCount(2);
  await card.getByRole('button', { name: 'Add step' }).click();
  const added = card.getByRole('textbox', { name: 'Step 3', exact: true });
  await expect(added).toBeFocused();
  await expect(card.getByTestId('plan-revise-steps')).toBeDisabled();
  await added.fill('验证兼容性');
  await added.dispatchEvent('compositionstart', { data: '验' });
  await added.dispatchEvent('keydown', {
    key: 'Escape',
    code: 'Escape',
    isComposing: true,
    keyCode: 229,
  });
  await added.dispatchEvent('compositionend', { data: '验' });
  await expect(added).toHaveValue('验证兼容性');
  await added.press('ControlOrMeta+Enter');
  await expect(page.getByTestId('permission-mode')).toHaveText(/Plan/u);
  await expect(card.getByTestId('plan-approve-manual')).toHaveCount(0);
  await prefer(page, { key: 'language', value: 'zh-CN' });
  await expect(card.getByTestId('plan-revise-steps')).toHaveText('提交修改');
  await card.locator('.approval-box').screenshot({ path: info.outputPath('edit.png') });
  await card.getByTestId('plan-revise-steps').click();
  await expect(card.locator('.plan-steps')).toContainText('验证兼容性');
  const revision = lastUserTurn(
    (await requests(mock, 'planning-lifecycle'))[2]?.body ?? {},
  ).results;
  expect(revision).toContain(
    '1. 读取解析逻辑\n2. 修复边界条件\n3. 验证兼容性\n\n## 风险\n保留现有输入格式。',
  );
  expect(revision).not.toContain('更新说明');
  await expect(page.getByTestId('active-checklist')).toHaveCount(0);
  await card.getByTestId('plan-approve-manual').click();
  await prefer(page, { key: 'language', value: 'en' });
  const active = page.getByTestId('active-checklist');
  await expect(active).toContainText('1/3 done');
  await expect(page.getByTestId('task-card')).toHaveCount(0);
  const anchor = await active.elementHandle();
  await active.locator('button').click();
  await expect(active.locator('[data-status="inProgress"]')).toHaveText('修复边界条件');
  await active.screenshot({ path: info.outputPath('running.png') });
  const form = page.locator('[data-approval-card="question"]');
  await form.getByLabel('Local sample').check();
  await form.getByTestId('question-submit').click();
  await expect(active).toContainText('2/4 done');
  await expect(active.locator('button')).toHaveAttribute('aria-expanded', 'true');
  expect(await anchor.evaluate((element) => element.isConnected)).toBe(true);
  await expect(active.locator('[data-status="blocked"]')).toContainText('验证兼容性');
  await form.getByLabel('Wait for sample').check();
  await form.getByTestId('question-submit').click();
  await idle(page);
  const saved = page.getByTestId('task-card');
  await expect(saved).toHaveCount(1);
  await expect(saved).toContainText('2/4 done');
  await expect(saved.locator('[data-status="blocked"]')).toContainText('验证兼容性');
  await prefer(page, { key: 'appearance.theme', value: 'dark' });
  await saved.screenshot({ path: info.outputPath('blocked-dark.png') });
  const id = await page.getByTestId('conversation').getAttribute('data-session-id');
  if (!id) throw new Error('Expected the active session ID');
  await page.reload();
  await page
    .locator(`[data-testid="session-row"][data-session-id="${id}"]`)
    .getByTestId('session-title')
    .click();
  await expect(saved).toContainText('2/4 done');
  const stored = await page.evaluate(
    async (session) =>
      JSON.parse(await window.piarc.transcriptWindow(session, null, 100)) as {
        harness: { plan: { plan: string; mode: string }; todos: { status: string }[] };
      },
    id,
  );
  expect(stored.harness.plan.plan).toContain('验证兼容性');
  expect(stored.harness.plan.mode).toBe('default');
  expect(stored.harness.todos.map((step) => step.status)).toEqual([
    'completed',
    'completed',
    'blocked',
    'pending',
  ]);
  await send(page, 'A compatible sample is now available.');
  await expect(saved).toContainText('4/4 done');
  await idle(page);
  await prefer(page, { key: 'language', value: 'zh-CN' });
  await expect(saved).toContainText('已完成 4/4');
  await saved.locator('.checklist').screenshot({ path: info.outputPath('completed.png') });
  if (record) await page.screencast.stop();
});

test('another window returning a plan invalidates the first window’s step draft', async ({
  app,
  page,
  workspaces,
  mock,
}) => {
  await planSession(app, page, workspaces, 'two plan reviewers', 'plan-review');
  const id = await page.getByTestId('conversation').getAttribute('data-session-id');
  if (!id) throw new Error('Expected the session ID');
  const opened = app.waitForEvent('window');
  await page.evaluate((session) => window.piarc.openSessionWindow(session), id);
  const other = await opened;
  const pending = other.locator('[data-approval-card="plan"]');
  await expect(pending).toContainText('Fix the parser bound');
  const first = page.locator('[data-approval-card="plan"]');
  const original = await first.getAttribute('data-request-id');
  if (!original) throw new Error('Expected a ledger request ID');
  await first.getByTestId('plan-edit-steps').click();
  await first
    .getByRole('textbox', { name: 'Step 1', exact: true })
    .fill('Draft on the older revision');
  await send(other, 'Name the failing case before editing.');
  await expect(pending).not.toHaveAttribute('data-request-id', original);
  await expect(first).not.toHaveAttribute('data-request-id', original);
  await expect(first.getByTestId('plan-revise-steps')).toHaveCount(0);
  await expect(first).not.toContainText('Draft on the older revision');
  await expect(first).toContainText('bound.test.ts');
  expect(
    lastUserTurn((await requests(mock, 'plan-review'))[2]?.body ?? {}).texts.join(' '),
  ).toContain('Name the failing case before editing.');
  await expect(page.getByTestId('permission-mode')).toHaveText(/Plan/u);
});

test('an interrupted execution preserves the last saved step without a live indicator', async ({
  page,
  app,
  workspaces,
}) => {
  await planSession(app, page, workspaces, 'interrupted checklist', 'planning-lifecycle');
  const card = page.locator('[data-approval-card="plan"]');
  await card.getByTestId('plan-edit-steps').click();
  await card.getByRole('textbox', { name: 'Step 3', exact: true }).fill('验证兼容性');
  await card.getByTestId('plan-revise-steps').click();
  await expect(card.locator('.plan-steps')).toContainText('验证兼容性');
  await card.getByTestId('plan-approve-manual').click();
  await expect(page.getByTestId('active-checklist')).toContainText('1/3 done');
  await expect(page.locator('[data-approval-card="question"]')).toBeVisible();
  // Composer deliberately ignores clicks within 500 ms of replacing Send with Stop.
  await page.waitForTimeout(550);
  await page.getByTestId('composer-stop').click();
  await idle(page);
  await expect(page.getByTestId('active-checklist')).toHaveCount(0);
  const saved = page.getByTestId('task-card');
  await expect(saved).toContainText('1/3 done');
  await expect(saved).toContainText('Last reported progress');
  await expect(saved.locator('[data-status="inProgress"]')).toHaveAttribute('data-live', 'false');
});

test('a composer revision includes the unfinished step edits in the same steering message', async ({
  app,
  page,
  workspaces,
  mock,
}) => {
  await planSession(app, page, workspaces, 'two editing entrances', 'planning-lifecycle');
  const card = page.locator('[data-approval-card="plan"]');
  await card.getByTestId('plan-edit-steps').click();
  await card.getByRole('textbox', { name: 'Step 3', exact: true }).fill('验证兼容性');
  const original = await card.getAttribute('data-request-id');
  if (!original) throw new Error('Expected a request ID');
  await send(page, 'Keep the input format.');
  await expect(card).not.toHaveAttribute('data-request-id', original);
  await expect(card.getByTestId('plan-approve-manual')).toBeVisible();
  await expect(card.locator('.plan-steps')).toContainText('验证兼容性');
  const texts = lastUserTurn(
    (await requests(mock, 'planning-lifecycle'))[2]?.body ?? {},
  ).texts.join('\n');
  expect(texts).toContain('Keep the input format.');
  expect(texts).toContain('3. 验证兼容性');
  expect(texts).toContain('## 风险');
  await expect(page.getByTestId('permission-mode')).toHaveText(/Plan/u);
});
