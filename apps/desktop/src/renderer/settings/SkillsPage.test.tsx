// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DEFAULT_PREFERENCES } from '../../shared/preferences.js';
import { AppProvider } from '../app/app-context.js';
import { SkillsPage } from './SkillsPage.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const PACKAGE = {
  id: 'pi-lint-skills',
  kind: 'piPackage',
  source: { kind: 'npm', location: 'pi-lint-skills@1.2.0' },
  path: '/data/pi/npm/pi-lint-skills',
  scope: 'user',
  enabled: true,
  active: true,
};
const ITEM_PAGE = '#/settings/skills?tab=plugins&item=pi-lint-skills';

let dom: HTMLDivElement;
let root: Root;
beforeEach(() => {
  dom = document.createElement('div');
  document.body.append(dom);
  root = createRoot(dom);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  dom.remove();
  window.history.replaceState(null, '', '#');
});

const never = () => new Promise<string>(() => undefined);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The package's page, with an uninstall that ends when the returned function is called. */
async function packagePage(): Promise<() => Promise<void>> {
  let finish: ((answer: string) => void) | undefined;
  let removed = false;
  Object.assign(window, {
    piarc: {
      onAppEvent: () => () => undefined,
      subscribeEvents: vi.fn().mockResolvedValue(undefined),
      unsubscribeEvents: vi.fn().mockResolvedValue(undefined),
      configDiagnostics: vi
        .fn()
        .mockResolvedValue(JSON.stringify({ workspace: '/w', workspaces: ['/w'] })),
      listSkills: vi.fn(never),
      listCommands: vi.fn(never),
      listPackages: vi.fn(() =>
        Promise.resolve(JSON.stringify({ packages: removed ? [] : [PACKAGE] })),
      ),
      uninstallPackage: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            finish = (answer) => {
              removed = true;
              resolve(answer);
            };
          }),
      ),
    },
  });
  window.history.replaceState(null, '', ITEM_PAGE);
  await act(async () => {
    root.render(
      <AppProvider
        initial={{
          platform: 'darwin',
          preferences: DEFAULT_PREFERENCES,
          locale: 'en',
          focused: true,
          notificationsSupported: true,
        }}
      >
        <SkillsPage />
      </AppProvider>,
    );
    await settle();
  });
  const press = async (testId: string) => {
    const button = dom.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
    if (button === null) throw new Error(`no ${testId}`);
    await act(async () => {
      button.click();
      await settle();
    });
  };
  await press('package-uninstall-start');
  await press('package-uninstall');
  return async () => {
    await act(async () => {
      finish?.('{}');
      await settle();
    });
  };
}

it('goes back to the list once the package on its page is uninstalled', async () => {
  const finish = await packagePage();
  expect(dom.querySelector('[data-testid="package-detail"]')).not.toBeNull();
  await finish();
  expect(dom.querySelector('[data-testid="package-detail"]')).toBeNull();
  expect(window.location.hash).toBe('#/settings/skills?tab=plugins');
});

it('leaves the address alone when it moved to another page before the uninstall ended', async () => {
  const finish = await packagePage();
  // A link to the audit while the settings surface has not yet swapped this page out.
  window.location.hash = '#/settings/permissions?audit=plugin';
  await finish();
  expect(window.location.hash).toBe('#/settings/permissions?audit=plugin');
});
