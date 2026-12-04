// T09-A06 and the streaming render rules (architecture section 8.4): code is highlighted in the
// worker, a streaming code block shows plain text until its fence closes, open markup is closed
// while streaming, and a streaming delta re-renders only the streaming row.
import type { Page } from '@playwright/test';

import { expect, test } from './fixtures.js';
import {
  addMessage,
  loadHistory,
  openLab,
  renderCounts,
  resetRenderCounts,
  settled,
  streamTurn,
} from './transcript.js';

test.beforeEach(async ({ page }) => {
  await openLab(page);
});

/** Records the states the first code block of the streaming row goes through. */
async function watchCodeBlock(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen = new Set<string>();
    (globalThis as { __codeStates?: Set<string> }).__codeStates = seen;
    const tick = (): void => {
      const block = document.querySelector('[data-row-id^="lab-turn"] [data-testid="code-block"]');
      if (block !== null) {
        const colored = block.querySelector('code span[style*="color"]') !== null;
        seen.add(
          `${block.getAttribute('data-complete') ?? '?'}/${block.getAttribute('data-highlight') ?? '?'}/${colored ? 'colored' : 'plain'}`,
        );
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

test('a streaming code block is plain text until its fence closes, then highlighted', async ({
  page,
}, testInfo) => {
  await watchCodeBlock(page);
  const message = [
    'Before the code.',
    '',
    '```ts',
    ...Array.from(
      { length: 12 },
      (_, line) => `const value${String(line)}: number = ${String(line)};`,
    ),
    '```',
    '',
    'After the code.',
  ].join('\n');
  const [id] = await streamTurn(page, { tokensPerSecond: 150, messages: [message] });
  if (id === undefined) {
    throw new Error('no streamed item');
  }
  await settled(page, id);
  const block = page.locator(`[data-row-id="${id}"] [data-testid="code-block"]`);
  await expect(block).toHaveAttribute('data-highlight', 'highlighted');
  await expect(block.locator('code span[style*="color"]').first()).toBeVisible();
  // Let the recorder's animation frame see the final state.
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
  );
  const states = await page.evaluate(() => [
    ...((globalThis as { __codeStates?: Set<string> }).__codeStates ?? []),
  ]);
  // While streaming: incomplete and plain; at the end: complete and colored.
  expect(states).toContain('false/plain/plain');
  expect(states).toContain('true/highlighted/colored');
  expect(states).not.toContain('false/highlighted/colored');
  await page.screenshot({ path: testInfo.outputPath('highlighted.png') });
});

test('grammars and themes load in the worker, not in the page', async ({ page }) => {
  const id = await addMessage(page, '```rust\nfn main() { println!("hi"); }\n```');
  await settled(page, id);
  await expect(page.locator(`[data-row-id="${id}"] [data-testid="code-block"]`)).toHaveAttribute(
    'data-highlight',
    'highlighted',
  );
  const loaded = await page.evaluate(() =>
    performance.getEntriesByType('resource').map((entry) => new URL(entry.name).pathname),
  );
  // The page itself fetched none of the grammar or theme chunks; the worker did.
  expect(loaded.filter((name) => /\/(rust|github-(light|dark))-[^/]+\.js$/u.test(name))).toEqual(
    [],
  );
});

test('unknown languages and indented code stay plain', async ({ page }) => {
  const id = await addMessage(page, '```no-such-language\nplain\n```\n\n    indented code\n');
  await settled(page, id);
  const blocks = page.locator(`[data-row-id="${id}"] [data-testid="code-block"]`);
  await expect(blocks).toHaveCount(2);
  for (const block of await blocks.all()) {
    await expect(block).toHaveAttribute('data-highlight', 'plain');
  }
});

test('open emphasis renders as emphasis while streaming', async ({ page }) => {
  await page.evaluate(() => {
    const seen = { strong: false };
    (globalThis as { __strongSeen?: typeof seen }).__strongSeen = seen;
    const tick = (): void => {
      if (document.querySelector('[data-row-id^="lab-turn"] strong') !== null) {
        seen.strong = true;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  const message = 'Streaming **bold text whose closing marker never arrives, word after word';
  const [id] = await streamTurn(page, { tokensPerSecond: 60, messages: [message] });
  expect(
    await page.evaluate(() => (globalThis as { __strongSeen?: { strong: boolean } }).__strongSeen),
  ).toEqual({ strong: true });
  // Finished: the message equals a one-shot parse, where the unclosed marker is literal text.
  const row = page.locator(`[data-testid="agent-message"][data-row-id="${String(id)}"]`);
  await expect(row).toContainText('**bold text');
  await expect(row.locator('strong')).toHaveCount(0);
});

test('a streaming delta re-renders only the streaming row', async ({ page }) => {
  await loadHistory(page, 30);
  await resetRenderCounts(page);
  const [id] = await streamTurn(page, { tokensPerSecond: 100, seconds: 3 });
  const counts = await renderCounts(page);
  expect(Object.keys(counts)).toEqual([id]);
  expect(counts[String(id)]).toBeGreaterThan(20);
});

test('long reply tables scroll inside the card and keep aligned headers visible', async ({
  page,
}) => {
  const markdown = [
    '| Package | Notes | Count |',
    '| :--- | :---: | ---: |',
    ...Array.from({ length: 40 }, (_, i) => `| Module ${String(i + 1)} | Stable | ${String(i)} |`),
  ].join('\n');
  const id = await addMessage(page, markdown);
  const card = page.locator(`[data-row-id="${id}"] figure`);
  await expect(card.locator('figcaption')).toHaveText('40 rows · 3 columns');
  const edges = await card.evaluate((el) => {
    const mark = el.querySelector('.md-table-mark');
    const action = el.querySelector('.md-table-actions button:last-child');
    const frame = el.querySelector('.md-table-wrap');
    if (!mark || !action || !frame) throw new Error('Missing table header or frame');
    const bounds = frame.getBoundingClientRect();
    return [
      Math.abs(mark.getBoundingClientRect().left - bounds.left),
      Math.abs(action.getBoundingClientRect().right - bounds.right),
    ];
  });
  expect(edges).toEqual([0, 0]);
  const last = card.getByRole('columnheader', { name: 'Count' });
  await expect(last).toHaveCSS('text-align', 'end');
  const viewport = card.locator('.md-table-wrap');
  const top = await last.evaluate((el) => el.getBoundingClientRect().top);
  await viewport.press('End');
  await expect(viewport).toBeFocused();
  await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(
    Math.abs((await last.evaluate((el) => el.getBoundingClientRect().top)) - top),
  ).toBeLessThan(2);
  await expect(card.getByRole('cell', { name: 'Module 40' })).toBeInViewport();
});

test('a wide Mermaid diagram fits its image ratio and shares one header with its source', async ({
  page,
}) => {
  const source =
    'flowchart LR\n' +
    Array.from({ length: 16 }, (_, i) => `n${String(i)}[Module ${String(i)}]`).join(' --> ');
  const id = await addMessage(page, '~~~mermaid\n' + source + '\n~~~');
  const diagram = page.locator(`[data-row-id="${id}"] .md-diagram`);
  await expect(diagram).toHaveAttribute('data-state', 'drawn', { timeout: 20_000 });
  const image = diagram.locator('.md-diagram-body img');
  const error = await image.evaluate((el) => {
    const r = el.getBoundingClientRect(),
      w = Number(el.getAttribute('width')),
      h = Number(el.getAttribute('height'));
    return Math.abs(r.height - (r.width * h) / w);
  });
  expect(error).toBeLessThan(1.5);
  await diagram.getByTestId('diagram-toggle').click();
  const pre = diagram.locator('pre');
  await expect(pre).toBeVisible();
  expect(await pre.textContent()).toBe(source);
  await expect(diagram.getByRole('button', { name: /Copy/u })).toHaveCount(1);
});

test('the label of a round mind map root is centered in the exported image', async ({ page }) => {
  const id = await addMessage(page, '~~~mermaid\nmindmap\n  root((Spring Core))\n~~~');
  const img = page.locator(`[data-row-id="${id}"] .md-diagram-body img`);
  await expect(img).toBeVisible();
  // Sample the actual rendered pixels on the middle band of the circle. Its text is
  // darker than the solid neutral fill; the outside of the circle is transparent.
  const centerError = await img.evaluate(async (el: HTMLImageElement) => {
    await el.decode();
    const svg = new DOMParser().parseFromString(
      decodeURIComponent(el.src.slice(el.src.indexOf(',') + 1)),
      'image/svg+xml',
    );
    const node = svg.querySelector('.section-root');
    const circle = node?.querySelector('circle');
    const move = /translate\(([^, ]+)[, ]+([^)]+)\)/u.exec(node?.getAttribute('transform') ?? '');
    const view = svg.documentElement.getAttribute('viewBox')?.split(/\s+/u).map(Number);
    if (!move || !circle || !view) throw new Error('Missing diagram geometry');
    const radius = Number(circle.getAttribute('r'));
    const cx = Number(move[1]) - Number(view[0]),
      cy = Number(move[2]) - Number(view[1]);
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(Number(view[2]));
    canvas.height = Math.ceil(Number(view[3]));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No drawing context');
    ctx.drawImage(el, 0, 0, Number(view[2]), Number(view[3]));
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let min = Infinity,
      max = -Infinity;
    for (
      let y = Math.max(0, Math.floor(cy - radius / 2));
      y < Math.min(canvas.height, cy + radius / 2);
      y++
    ) {
      for (let x = 0; x < canvas.width; x++) {
        const i = (y * canvas.width + x) * 4;
        if ((pixels[i + 3] ?? 0) > 200 && (pixels[i] ?? 255) < 90) {
          min = Math.min(min, x);
          max = Math.max(max, x);
        }
      }
    }
    if (!Number.isFinite(min)) throw new Error('No label pixels');
    return Math.abs((min + max) / 2 - cx);
  });
  expect(centerError).toBeLessThan(3);
});
