// T09-A11: scroll following. At the bottom, growth keeps the view at the bottom; scrolling up
// (wheel, keyboard, scrollbar) beyond the release distance stops following; scrolling back
// within the resume distance follows again; beyond the button distance "Back to bottom" shows.
import { writeFile } from 'node:fs/promises';

import type { Page } from '@playwright/test';

import { expect, test } from './fixtures.js';
import {
  addMessage,
  loadHistory,
  openLab,
  scrollState,
  scrollThresholds,
  streamTurn,
} from './transcript.js';

/** Largest distance from the bottom seen after each painted frame for `ms`. */
async function maxDistanceWhileGrowing(
  page: Page,
  ms: number,
): Promise<{ max: number; grew: number; samples: number }> {
  return page.evaluate(async (duration) => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="transcript-scroller"]');
    if (scroller === null) {
      throw new Error('no scroller');
    }
    const startHeight = scroller.scrollHeight;
    let max = 0;
    let samples = 0;
    const end = performance.now() + duration;
    while (performance.now() < end) {
      // Sample after the frame was painted: requestAnimationFrame, then a task.
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await new Promise((resolve) => setTimeout(resolve, 0));
      samples += 1;
      max = Math.max(max, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight);
    }
    return { max, grew: scroller.scrollHeight - startHeight, samples };
  }, ms);
}

/**
 * Starts recording what the follow logic sees on the scroller (keys, wheel, scroll events with
 * the position and mode, and the first 40 animation frames) for `traced`'s failure message:
 * CI's macOS fails the release cases while local runs, even with the CPU throttled, pass.
 */
async function traceScroll(page: Page): Promise<void> {
  await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="transcript-scroller"]');
    if (scroller === null) throw new Error('no scroller');
    const trace: string[] = [];
    Reflect.set(globalThis, '__scrollTrace', trace);
    const start = performance.now();
    const at = (): string => (performance.now() - start).toFixed(1);
    const mode = (): string =>
      document.querySelector('[data-testid="transcript"]')?.getAttribute('data-following') ?? '?';
    for (const type of ['keydown', 'wheel', 'scroll']) {
      scroller.addEventListener(
        type,
        (event) => {
          const key = event instanceof KeyboardEvent ? ` ${event.key}` : '';
          trace.push(
            `${at()} ${type}${key} top=${String(Math.round(scroller.scrollTop))} following=${mode()}`,
          );
        },
        { capture: true, passive: true },
      );
    }
    let frames = 0;
    const frame = (): void => {
      frames += 1;
      trace.push(`${at()} frame following=${mode()}`);
      if (frames < 40) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
}

/** Runs `check`; a failure carries the trace `traceScroll` recorded. */
async function traced(page: Page, check: () => Promise<void>): Promise<void> {
  try {
    await check();
  } catch (error) {
    const trace = await page.evaluate((): unknown => Reflect.get(globalThis, '__scrollTrace'));
    const lines = Array.isArray(trace) ? trace.map(String).join('\n') : 'no trace';
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\nscroll trace:\n${lines}`,
      { cause: error },
    );
  }
}

/** Marks user input (a wheel event that does not scroll) and sets the scroll position. */
async function userScrollTo(page: Page, distanceFromBottom: number): Promise<void> {
  await page.evaluate((distance) => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="transcript-scroller"]');
    if (scroller === null) {
      throw new Error('no scroller');
    }
    const next = scroller.scrollHeight - scroller.clientHeight - distance;
    if (next === scroller.scrollTop) return;
    const changed = new Promise<void>((resolve) => {
      scroller.addEventListener(
        'scroll',
        () => {
          resolve();
        },
        { once: true },
      );
    });
    scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 0, bubbles: true }));
    scroller.scrollTop = next;
    return changed;
  }, distanceFromBottom);
}

/** Follow is allowed to pin after the configured user-input grace period. */
async function waitForFollowAfterInput(page: Page): Promise<void> {
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-following', 'true');
  await page.evaluate(async () => {
    const threshold = globalThis.__piarcTranscriptLab?.scrollThresholds().userInputWindowMs;
    if (threshold === undefined) throw new Error('missing scroll thresholds');
    const until = performance.now() + threshold;
    while (performance.now() <= until) await new Promise(requestAnimationFrame);
  });
}

/**
 * Waits until the list's height holds for 10 frames: the history's rows measured and their
 * Markdown rendered. Until then the virtual list moves scrollTop itself to keep its anchor (a
 * first measurement above the fold), which cancels a key's smooth scroll and looks like a user
 * scroll to the follow logic: on CI's macOS PageUp arrived during that work, 300 ms before
 * its first frame, and never scrolled.
 */
async function layoutSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="transcript-scroller"]');
    if (scroller === null) throw new Error('no scroller');
    const deadline = performance.now() + 15_000;
    let last = -1;
    let still = 0;
    while (still < 10) {
      if (performance.now() > deadline) throw new Error('the transcript kept changing height');
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const height = scroller.scrollHeight;
      still = height === last ? still + 1 : 0;
      last = height;
    }
  });
}

test.beforeEach(async ({ page }) => {
  await openLab(page);
  await loadHistory(page, 200);
  await layoutSettled(page);
});

test('keeps the bottom in view while a reply streams', async ({ app, page }, testInfo) => {
  const displays = await app.evaluate(({ BrowserWindow, screen }) => {
    const window = BrowserWindow.getAllWindows()[0];
    if (window === undefined) throw new Error('No transcript window');
    const current = screen.getDisplayMatching(window.getBounds());
    const fastest = screen
      .getAllDisplays()
      .reduce(
        (best, display) => (display.displayFrequency > best.displayFrequency ? display : best),
        current,
      );
    if (fastest.id !== current.id) window.setPosition(fastest.workArea.x, fastest.workArea.y);
    return {
      availableHz: screen.getAllDisplays().map((display) => display.displayFrequency),
      windowHz: screen.getDisplayMatching(window.getBounds()).displayFrequency,
    };
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const streaming = streamTurn(page, { tokensPerSecond: 200, seconds: 4 });
  await page.locator('[data-testid="agent-message"][aria-busy="true"]').first().waitFor();
  const measurement = await maxDistanceWhileGrowing(page, 2_000);
  await writeFile(
    testInfo.outputPath('scroll-follow.json'),
    JSON.stringify({ ...displays, cpuThrottlingRate: 4, ...measurement }, null, 2),
  );
  const { max, grew } = measurement;
  expect(grew).toBeGreaterThan(200);
  expect(max).toBeLessThanOrEqual(1);
  await streaming;
  expect((await scrollState(page)).following).toBe(true);
});

test('the wheel releases and resumes following', async ({ page }, testInfo) => {
  const streaming = streamTurn(page, { tokensPerSecond: 200, seconds: 5 });
  await page.locator('[data-testid="agent-message"][aria-busy="true"]').first().waitFor();
  const box = await page.getByTestId('transcript').boundingBox();
  if (box === null) {
    throw new Error('no transcript box');
  }
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await traceScroll(page);
  await page.mouse.wheel(0, -600);
  await traced(page, () =>
    expect(page.getByTestId('transcript')).toHaveAttribute('data-following', 'false'),
  );
  const released = await scrollState(page);
  expect(released.following).toBe(false);
  await expect(page.getByTestId('back-to-bottom')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('released.png') });
  // Growth no longer moves the view.
  await expect
    .poll(async () => (await scrollState(page)).scrollHeight)
    .toBeGreaterThan(released.scrollHeight);
  const later = await scrollState(page);
  expect(later.scrollTop).toBe(released.scrollTop);
  expect(later.scrollHeight).toBeGreaterThan(released.scrollHeight);

  await page.mouse.wheel(0, 100_000);
  await waitForFollowAfterInput(page);
  expect((await scrollState(page)).following).toBe(true);
  const { max } = await maxDistanceWhileGrowing(page, 800);
  expect(max).toBeLessThanOrEqual(1);
  await expect(page.getByTestId('back-to-bottom')).toBeHidden();
  await streaming;
});

test('the keyboard releases following and "Back to bottom" restores it', async ({ page }) => {
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('[data-testid="transcript-scroller"]')?.focus();
  });
  await traceScroll(page);
  await page.keyboard.press('PageUp');
  await traced(page, () =>
    expect(page.getByTestId('transcript')).toHaveAttribute('data-following', 'false'),
  );
  expect((await scrollState(page)).following).toBe(false);
  await page.getByTestId('back-to-bottom').click();
  const state = await scrollState(page);
  expect(state.following).toBe(true);
  expect(state.distanceFromBottom).toBeLessThanOrEqual(1);
  await expect(page.getByTestId('back-to-bottom')).toBeHidden();
  await addMessage(page, 'A new reply after jumping back.\n\nWith a second paragraph.');
  expect((await scrollState(page)).distanceFromBottom).toBeLessThanOrEqual(1);
});

test('dragging the scrollbar releases following', async ({ page }) => {
  // Following, so the scrollbar thumb sits at the bottom end of the track.
  const geometry = await page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="transcript-scroller"]');
    if (scroller === null) {
      throw new Error('no scroller');
    }
    const box = scroller.getBoundingClientRect();
    return {
      x: box.right - (scroller.offsetWidth - scroller.clientWidth) / 2,
      y: box.top + scroller.clientHeight - 4,
      scrollbar: scroller.offsetWidth - scroller.clientWidth,
    };
  });
  // The transcript styles its scrollbar, so it is never a hidden overlay scrollbar.
  expect(geometry.scrollbar).toBeGreaterThan(0);
  await page.mouse.move(geometry.x, geometry.y);
  await page.mouse.down();
  await page.mouse.move(geometry.x, geometry.y - 150, { steps: 10 });
  await page.mouse.up();
  await expect(page.getByTestId('transcript')).toHaveAttribute('data-following', 'false');
  const state = await scrollState(page);
  expect(state.distanceFromBottom).toBeGreaterThan(100);
  expect(state.following).toBe(false);
});

test('release, resume and button thresholds', async ({ page }) => {
  const { releasePx, resumePx, buttonPx } = await scrollThresholds(page);
  await userScrollTo(page, releasePx);
  expect((await scrollState(page)).following).toBe(true);
  await userScrollTo(page, releasePx + 1);
  expect((await scrollState(page)).following).toBe(false);

  await userScrollTo(page, buttonPx);
  await expect(page.getByTestId('back-to-bottom')).toBeHidden();
  await userScrollTo(page, buttonPx + 1);
  await expect(page.getByTestId('back-to-bottom')).toBeVisible();
  // Released: a new message does not move the view.
  const before = await scrollState(page);
  await addMessage(page, 'Grows while released.');
  expect((await scrollState(page)).scrollTop).toBe(before.scrollTop);

  await userScrollTo(page, resumePx + 1);
  expect((await scrollState(page)).following).toBe(false);
  await userScrollTo(page, resumePx);
  expect((await scrollState(page)).following).toBe(true);
  await waitForFollowAfterInput(page);
  await addMessage(page, 'Grows while following.');
  expect((await scrollState(page)).distanceFromBottom).toBeLessThanOrEqual(1);
});

// A narrower list (a classic scrollbar appearing takes about 12 px, W1) re-measures the rows on
// screen. Rows whose height did not change keep their measured height instead of falling back
// to the estimate, so no row overlaps the next.
test('rows on screen keep their heights when the list gets narrower', async ({ page }) => {
  const overlaps = await page.evaluate(async () => {
    const scroller = document.querySelector<HTMLElement>('[data-testid="transcript-scroller"]');
    if (scroller === null) {
      throw new Error('no scroller');
    }
    const painted = (): Promise<void> =>
      new Promise((resolve) => {
        requestAnimationFrame(() => setTimeout(resolve, 0));
      });
    const width = scroller.clientWidth;
    scroller.style.borderRight = '12px solid transparent';
    for (let frame = 0; frame < 10; frame += 1) await painted();
    if (scroller.clientWidth >= width) {
      throw new Error(
        `the list did not get narrower: ${String(width)} → ${String(scroller.clientWidth)}`,
      );
    }
    const boxes = [...scroller.querySelectorAll<HTMLElement>('.transcript-row')]
      .map((row) => ({ id: row.dataset.rowId ?? '', box: row.getBoundingClientRect() }))
      .sort((a, b) => a.box.top - b.box.top);
    const found: string[] = [];
    boxes.forEach((row, i) => {
      const previous = boxes[i - 1];
      if (previous !== undefined && row.box.top < previous.box.bottom - 0.5) {
        found.push(
          `${previous.id} ends at ${String(previous.box.bottom)}, ${row.id} starts at ${String(row.box.top)}`,
        );
      }
    });
    return found;
  });
  expect(overlaps).toEqual([]);
});
