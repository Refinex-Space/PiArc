// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DEFAULT_PREFERENCES } from '../../shared/preferences.js';
import { AppProvider } from '../app/app-context.js';
import { ModelSettingsSection } from './ModelSettingsSection.js';
import type { CatalogEntry, ProviderSettings } from './provider-form.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

it('offers only the supported server strategies and preserves the other per-model settings on save', () => {
  Object.assign(window, { piarc: { onAppEvent: () => () => undefined } });
  const dom = document.createElement('div');
  const root = createRoot(dom);
  const save = vi.fn();
  const model: CatalogEntry = {
    provider: 'anthropic',
    id: 'example',
    name: 'Example',
    contextWindow: 100000,
    vision: false,
    efforts: [],
    toolReliability: 'unknown',
    serverContextEdits: ['clearTools'],
  };
  const key = 'anthropic/example';
  const settings: ProviderSettings = {
    providers: [],
    builtinProviders: [],
    loginProviders: [],
    catalogModels: [model],
    models: { [key]: { displayName: 'Work' } },
    aliases: {},
    disabled: [],
    accounts: [],
    auxiliary: null,
    auxiliaryAlias: null,
    vision: null,
    catalogRefresh: false,
  };
  try {
    act(() => {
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
          <ModelSettingsSection settings={settings} save={save} busy={false} />
        </AppProvider>,
      );
    });
    const edit = dom.querySelector<HTMLButtonElement>(
      '[data-testid="model-edit-anthropic/example"]',
    );
    expect(edit).toBeTruthy();
    act(() => {
      edit?.click();
    });
    const select = dom.querySelector<HTMLSelectElement>('select[id$="-compaction"]');
    expect(select && Array.from(select.options, (option) => option.value)).toEqual([
      '',
      'clearTools',
    ]);
    if (!select) throw new Error('Missing context management setting');
    act(() => {
      select.value = 'clearTools';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    act(() => {
      dom
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(save).toHaveBeenCalledWith(
      JSON.stringify({
        models: { [key]: { serverContextEdit: 'clearTools', displayName: 'Work' } },
        aliases: {},
      }),
    );
  } finally {
    act(() => {
      root.unmount();
    });
  }
});

it('shows the automatic Edit format and saves a chosen one with the other settings', () => {
  Object.assign(window, { piarc: { onAppEvent: () => () => undefined } });
  const dom = document.createElement('div');
  const root = createRoot(dom);
  const save = vi.fn();
  const model: CatalogEntry = {
    provider: 'anthropic',
    id: 'claude-example',
    name: 'Claude example',
    contextWindow: 100000,
    vision: false,
    efforts: [],
    toolReliability: 'verified',
    editFormat: 'anchored',
  };
  const key = 'anthropic/claude-example';
  const settings: ProviderSettings = {
    providers: [],
    builtinProviders: [],
    loginProviders: [],
    catalogModels: [model],
    models: { [key]: { displayName: 'Work' } },
    aliases: {},
    disabled: [],
    accounts: [],
    auxiliary: null,
    auxiliaryAlias: null,
    vision: null,
    catalogRefresh: false,
  };
  try {
    act(() => {
      root.render(
        <AppProvider
          initial={{
            platform: 'win32',
            preferences: DEFAULT_PREFERENCES,
            locale: 'en',
            focused: true,
            notificationsSupported: true,
          }}
        >
          <ModelSettingsSection settings={settings} save={save} busy={false} />
        </AppProvider>,
      );
    });
    act(() => {
      dom.querySelector<HTMLButtonElement>(`[data-testid="model-edit-${key}"]`)?.click();
    });
    const select = dom.querySelector<HTMLSelectElement>('[data-testid="model-edit-format"]');
    if (!select) throw new Error('Missing Edit format setting');
    expect(Array.from(select.options, (option) => [option.value, option.text])).toEqual([
      ['', 'Automatic (Line anchors)'],
      ['replace', 'Exact replacement'],
      ['anchored', 'Line anchors'],
      ['patch', 'Patch (experimental)'],
    ]);
    act(() => {
      select.value = 'replace';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    act(() => {
      dom
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(save).toHaveBeenCalledWith(
      JSON.stringify({
        models: { [key]: { displayName: 'Work', editFormat: 'replace' } },
        aliases: {},
      }),
    );
  } finally {
    act(() => {
      root.unmount();
    });
  }
});

it("declares a custom endpoint model's capabilities and explains the automatic choice (ADR-0147)", () => {
  Object.assign(window, { piarc: { onAppEvent: () => () => undefined } });
  const dom = document.createElement('div');
  const root = createRoot(dom);
  const save = vi.fn();
  const custom: CatalogEntry = {
    provider: 'relay',
    id: 'deepseek-v4-pro',
    name: 'deepseek-v4-pro',
    contextWindow: 128000,
    maxOutput: 16384,
    vision: false,
    efforts: ['off'],
    toolReliability: 'unknown',
    harness: {
      identity: {
        vendor: 'deepseek',
        family: 'deepseek',
        version: '4',
        name: 'deepseek-v4-pro',
        host: 'custom',
      },
      decisions: [
        {
          dimension: 'editFormat',
          value: 'replace',
          source: 'rule',
          rule: 'edit.replace.deepseek',
          validation: 'reference',
        },
      ],
    },
  };
  const builtin: CatalogEntry = {
    provider: 'anthropic',
    id: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    contextWindow: 1000000,
    vision: true,
    efforts: ['off', 'high'],
    toolReliability: 'verified',
  };
  const settings: ProviderSettings = {
    providers: [
      {
        id: 'relay',
        kind: 'custom',
        api: 'openai-completions',
        baseUrl: 'https://relay.example/v1',
        models: ['deepseek-v4-pro'],
        hasCredential: true,
      },
    ],
    builtinProviders: [],
    loginProviders: [],
    catalogModels: [custom, builtin],
    models: {},
    aliases: {},
    disabled: [],
    accounts: [],
    auxiliary: null,
    auxiliaryAlias: null,
    vision: null,
    catalogRefresh: false,
  };
  const render = () => {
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
        <ModelSettingsSection settings={settings} save={save} busy={false} />
      </AppProvider>,
    );
  };
  const change = (selector: string, value: string) => {
    const field = dom.querySelector<HTMLInputElement | HTMLSelectElement>(selector);
    if (!field) throw new Error(`missing ${selector}`);
    act(() => {
      if (field instanceof HTMLInputElement) {
        const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        descriptor?.set?.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        field.value = value;
        field.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
  };
  try {
    act(render);
    act(() => {
      dom
        .querySelector<HTMLButtonElement>('[data-testid="model-edit-relay/deepseek-v4-pro"]')
        ?.click();
    });
    expect(dom.querySelector('[data-testid="model-identity"]')?.textContent).toBe(
      'Recognized as deepseek 4',
    );
    expect(
      dom.querySelector('[data-testid="model-edit-format-rule"]')?.getAttribute('aria-label'),
    ).toBe(
      'Chosen by rule edit.replace.deepseek: taken from another agent, not measured with PiArc',
    );
    change('[data-testid="model-reasoning"]', 'on');
    change('[data-testid="model-max-output"]', '0');
    act(() => {
      dom
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(save).not.toHaveBeenCalled();
    expect(dom.querySelector('[role="alert"]')?.textContent).toBe('Enter 1 to 10,000,000 tokens.');
    change('[data-testid="model-max-output"]', '65,536');
    act(() => {
      dom
        .querySelector('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(save).toHaveBeenCalledWith(
      JSON.stringify({
        models: { 'relay/deepseek-v4-pro': { reasoning: true, maxOutput: 65536 } },
        aliases: {},
      }),
    );
    // A built-in model takes these facts from the catalog: no declaration fields.
    act(() => {
      dom
        .querySelector<HTMLButtonElement>('[data-testid="model-edit-anthropic/claude-sonnet-5"]')
        ?.click();
    });
    expect(dom.querySelector('[data-testid="model-reasoning"]')).toBeNull();
    expect(dom.querySelector('[data-testid="model-max-output"]')).toBeNull();
  } finally {
    act(() => {
      root.unmount();
    });
  }
});

it('chooses a vision model among the models that take images and keeps it on other saves (ADR-0147)', () => {
  Object.assign(window, { piarc: { onAppEvent: () => () => undefined } });
  const dom = document.createElement('div');
  const root = createRoot(dom);
  const save = vi.fn();
  const entry = (id: string, vision: boolean): CatalogEntry => ({
    provider: 'relay',
    id,
    name: id,
    contextWindow: 128000,
    vision,
    efforts: [],
    toolReliability: 'unknown',
  });
  const settings: ProviderSettings = {
    providers: [],
    builtinProviders: [],
    loginProviders: [],
    catalogModels: [entry('text-only', false), entry('eyes', true), entry('turned-on', false)],
    // The user turned image input on for one model: it may describe images too.
    models: { 'relay/turned-on': { vision: true } },
    aliases: { fast: 'relay/text-only' },
    disabled: [],
    accounts: [],
    auxiliary: null,
    auxiliaryAlias: null,
    vision: null,
    catalogRefresh: false,
  };
  try {
    act(() => {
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
          <ModelSettingsSection settings={settings} save={save} busy={false} />
        </AppProvider>,
      );
    });
    const select = dom.querySelector<HTMLSelectElement>('[data-testid="vision-model"]');
    if (!select) throw new Error('Missing vision model setting');
    expect(Array.from(select.options, (option) => option.value)).toEqual([
      '',
      'relay/eyes',
      'relay/turned-on',
    ]);
    act(() => {
      select.value = 'relay/eyes';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(save).toHaveBeenLastCalledWith(
      JSON.stringify({
        models: { 'relay/turned-on': { vision: true } },
        aliases: { fast: 'relay/text-only' },
        vision: { provider: 'relay', id: 'eyes' },
      }),
    );
  } finally {
    act(() => {
      root.unmount();
    });
  }
});
