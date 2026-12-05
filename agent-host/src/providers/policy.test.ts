import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { assert, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { analyzeEnvironment } from './environment-analysis.js';
import { SessionRegistry } from '../runtime/session-registry.js';
import { supportedEfforts } from './catalog.js';
import { openWorkspace } from '../runtime/workspace.js';
import { credentialStatus, saveCredential } from './settings.js';
import { withImageInput } from './policy.js';
import { parsePreferences } from './preferences.js';
import { loginProviders, Logins } from './login.js';
import type { CoreBridge } from '../runtime/core-bridge.js';
import { listModels } from '../runtime/session-models.js';

let dir: string;
const baseUrl = 'https://relay.example.test';
const endpoint = { baseUrl, api: 'anthropic-messages', models: [{ id: 'chat' }] };
const key = 'fixture-test-only-secret';
const bound = {
  type: 'api_key',
  key,
  env: {
    PIARC_BOUND_BASE_URL: baseUrl,
    PIARC_BOUND_API: 'anthropic-messages',
    PIARC_CHANGE_ID: 'revision',
  },
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'piarc-provider-'));
  await writeFile(
    path.join(dir, 'models.json'),
    JSON.stringify({ providers: { relay: endpoint } }),
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  // Pi's model runtime (no close) may still write its cache into the directory: rm retries
  // ENOTEMPTY instead of failing the test that just passed.
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('the workspace model runtime', () => {
  it('isolated analysis sends selected fields to one confirmed endpoint and returns only a verdict', async () => {
    const store = new InMemoryCredentialStore();
    const { modelRuntime } = await openWorkspace(dir, dir, store);
    await saveCredential(modelRuntime, store, 'relay', bound, false);
    const target = { provider: 'relay', model: 'chat' };
    const { endpoint } = await analyzeEnvironment(modelRuntime, target);
    const requests: string[] = [];
    let output = 'PASS';
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input, init);
      expect(new URL(req.url).origin + new URL(req.url).pathname).toBe(baseUrl + '/v1/messages');
      expect(req.redirect).toBe('error');
      requests.push(await req.text());
      const events = [
        {
          type: 'message_start',
          message: {
            type: 'message',
            role: 'assistant',
            id: 'fixture',
            model: 'chat',
            content: [],
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: output } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ];
      return new Response(
        events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    });
    const selected = {
      ...target,
      recipient: endpoint,
      purpose: 'Is the item ready?',
      rows: [{ status: 'fixture-ready' }],
    };
    await expect(
      analyzeEnvironment(modelRuntime, { ...selected, recipient: 'https://other.example.test' }),
    ).rejects.toThrow();
    expect(requests).toHaveLength(0);
    await expect(analyzeEnvironment(modelRuntime, selected)).resolves.toEqual({
      endpoint,
      verdict: 'PASS',
    });
    expect(requests[0]).toContain('fixture-ready');
    expect(requests[0]).not.toContain('"tools":[');
    output = 'Business data must stay out of the verdict.';
    await expect(analyzeEnvironment(modelRuntime, selected)).resolves.toEqual({
      endpoint,
      verdict: 'INCONCLUSIVE',
    });
  });

  it('removes Anthropic OAuth and rejects direct login before prompting, including after a reload', async () => {
    const workspace = await openWorkspace(dir, dir, new InMemoryCredentialStore());
    await workspace.reload(false);
    const runtime = workspace.modelRuntime;
    expect(runtime.getProviders().find((p) => p.id === 'anthropic')?.auth.oauth).toBeUndefined();
    expect(runtime.getProvider('anthropic')?.auth.apiKey).toBeDefined();
    const prompt = vi.fn();
    await expect(
      runtime.login('anthropic', 'oauth', { prompt, notify: () => undefined }),
    ).rejects.toMatchObject({ kind: 'permissionDenied' });
    expect(prompt).not.toHaveBeenCalled();
  });

  it('lists sign-in providers for the settings window without Anthropic subscription OAuth (T29)', async () => {
    const workspace = await openWorkspace(dir, dir, new InMemoryCredentialStore());
    await workspace.reload(false);
    const offered = await loginProviders(workspace.modelRuntime);
    expect(offered.length).toBeGreaterThan(0);
    expect(offered.map((p) => p.id)).not.toContain('anthropic');
    expect(offered.every((p) => !p.signedIn)).toBe(true);
    // The settings Host's sign-in path refuses it too, before any interaction.
    const logins = new Logins(
      workspace.modelRuntime,
      { requestTyped: vi.fn() } as unknown as CoreBridge,
      () => undefined,
      {
        deviceId: () => '00000000-0000-4000-8000-000000000000',
        credentials: new InMemoryCredentialStore(),
      },
    );
    await expect(logins.start('login-1', 'anthropic')).rejects.toMatchObject({
      kind: 'invalidParams',
    });
    const listed = await listModels(workspace, undefined);
    expect(listed.loginProviders?.map((p) => p.id)).not.toContain('anthropic');
  });

  it('persists literal keys through ModelRuntime, checks the actual destination, and deletes the credential', async () => {
    const store = new InMemoryCredentialStore();
    const workspace = await openWorkspace(dir, dir, store);
    const runtime = workspace.modelRuntime;
    await saveCredential(runtime, store, 'relay', bound, false);
    expect(await credentialStatus(store, 'relay')).toEqual({
      hasCredential: true,
      changeId: 'revision',
    });
    const model = runtime.getModel('relay', 'chat');
    assert.isDefined(model);
    expect((await runtime.getAuth(model))?.auth.apiKey).toBe(key);
    expect((await runtime.getAuth(model))?.env).not.toHaveProperty('PIARC_BOUND_BASE_URL');
    // Editing a chat model list keeps a media grant valid when the same bound key is retained.
    await saveCredential(
      runtime,
      store,
      'relay',
      { ...bound, key: undefined, env: { ...bound.env, PIARC_CHANGE_ID: 'new-change' } },
      true,
    );
    expect(await store.read('relay')).toMatchObject({
      env: { PIARC_MEDIA_BINDING_ID: 'revision' },
    });
    expect((await runtime.getAuth(model))?.env).not.toHaveProperty('PIARC_MEDIA_BINDING_ID');

    await expect(
      runtime.getAuth({ ...model, baseUrl: 'https://other.example.test' }),
    ).rejects.toMatchObject({ kind: 'permissionDenied' });
    await expect(
      saveCredential(
        runtime,
        store,
        'relay',
        { ...bound, key: 'before-sk-ant-oat-fixture' },
        false,
      ),
    ).rejects.toMatchObject({ kind: 'permissionDenied' });
    // A credential arriving independently from the vault must also fail at request time.
    await store.modify('relay', () =>
      Promise.resolve({ type: 'api_key', key: 'before-sk-ant-oat-fixture' }),
    );
    await expect(runtime.getAuth(model)).rejects.toMatchObject({ kind: 'permissionDenied' });
    await saveCredential(runtime, store, 'relay', undefined, false);
    expect(await credentialStatus(store, 'relay')).toEqual({ hasCredential: false });
  });

  it("reads what Core declares for a custom endpoint's model in Pi's catalog (ADR-0147)", async () => {
    await writeFile(
      path.join(dir, 'models.json'),
      JSON.stringify({
        providers: {
          relay: {
            ...endpoint,
            models: [
              {
                id: 'chat',
                reasoning: true,
                maxTokens: 65_536,
                contextWindow: 131_072,
                input: ['text', 'image'],
              },
              { id: 'plain' },
            ],
          },
        },
      }),
    );
    const store = new InMemoryCredentialStore();
    await store.modify('relay', () => Promise.resolve({ type: 'api_key', key }));
    const { modelRuntime } = await openWorkspace(dir, dir, store);
    const declared = modelRuntime.getModel('relay', 'chat');
    const plain = modelRuntime.getModel('relay', 'plain');
    assert.isDefined(declared);
    assert.isDefined(plain);
    expect(declared).toMatchObject({
      reasoning: true,
      maxTokens: 65_536,
      contextWindow: 131_072,
      input: ['text', 'image'],
    });
    // Efforts become selectable only for the model declared as reasoning.
    expect(supportedEfforts(declared).length).toBeGreaterThan(1);
    expect(supportedEfforts(plain)).toEqual(['off']);
    // An undescribed model keeps Pi's defaults.
    expect(plain).toMatchObject({ reasoning: false, maxTokens: 16_384, contextWindow: 128_000 });
  });

  it('sends images to a model the user declared image-capable, and a note when turned off (ADR-0147)', async () => {
    const store = new InMemoryCredentialStore();
    await store.modify('relay', () => Promise.resolve({ type: 'api_key', key }));
    const workspace = await openWorkspace(dir, dir, store);
    const bodies: string[] = [];
    vi.stubGlobal('fetch', (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      bodies.push(typeof init?.body === 'string' ? init.body : '');
      return Promise.resolve(Response.json({ error: 'stop here' }, { status: 400 }));
    });
    const model = workspace.modelRuntime.getModel('relay', 'chat');
    assert.isDefined(model);
    // The custom endpoint's catalog entry takes text only.
    expect(model.input).toEqual(['text']);
    const image = { type: 'image' as const, data: 'iVBORw0KGgo=', mimeType: 'image/png' };
    const ask = (content: string) => [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: 'Look' }, image],
        timestamp: 0,
      },
      {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'Seen.' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop' as const,
        timestamp: 0,
      },
      { role: 'user' as const, content, timestamp: 0 },
    ];
    workspace.preferences.set(parsePreferences({ models: { 'relay/chat': { vision: true } } }));
    await workspace.modelRuntime.completeSimple(
      model,
      { messages: ask('Again') },
      { maxRetries: 0 },
    );
    expect(bodies[0]).toContain('iVBORw0KGgo=');
    expect(bodies[0]).not.toContain('image omitted');
    // Turned off again: the earlier image reaches the model as pi-ai's note.
    workspace.preferences.set(parsePreferences({ models: { 'relay/chat': { vision: false } } }));
    await workspace.modelRuntime.completeSimple(
      model,
      { messages: ask('Again') },
      { maxRetries: 0 },
    );
    expect(bodies[1]).not.toContain('iVBORw0KGgo=');
    expect(bodies[1]).toContain('image omitted');
    expect(withImageInput(model, false)).toBe(model);
    expect(withImageInput(model, true).input).toEqual(['text', 'image']);
  });

  it('redacts the provider key echoed by an HTTP error before the Pi session can persist it', async () => {
    const store = new InMemoryCredentialStore();
    await store.modify('relay', () => Promise.resolve({ type: 'api_key', key }));
    const { modelRuntime } = await openWorkspace(dir, dir, store);
    const fetch = vi.fn<typeof globalThis.fetch>(() =>
      Promise.resolve(
        Response.json(
          {
            type: 'error',
            error: { type: 'authentication_error', message: `invalid key: ${key}` },
          },
          { status: 401 },
        ),
      ),
    );
    vi.stubGlobal('fetch', fetch);
    const model = modelRuntime.getModel('relay', 'chat');
    assert.isDefined(model);
    const message = await modelRuntime.completeSimple(
      model,
      { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] },
      { maxRetries: 0 },
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(message.errorMessage).toContain('401');
    expect(message.errorMessage).toContain('[REDACTED]');
    expect(JSON.stringify(message)).not.toContain(key);
  });

  it('resolves cloud authentication with request-scoped settings', async () => {
    const store = new InMemoryCredentialStore();
    const { modelRuntime } = await openWorkspace(dir, dir, store);
    await saveCredential(
      modelRuntime,
      store,
      'amazon-bedrock',
      { type: 'api_key', key, env: { AWS_REGION: 'us-west-2' } },
      false,
    );
    await expect(modelRuntime.getAuth('amazon-bedrock')).resolves.toMatchObject({
      auth: { apiKey: key },
      env: { AWS_REGION: 'us-west-2' },
    });
    await saveCredential(
      modelRuntime,
      store,
      'amazon-bedrock',
      { type: 'api_key', env: { AWS_PROFILE: 'test-profile', AWS_REGION: 'us-west-2' } },
      false,
    );
    await expect(modelRuntime.getAuth('amazon-bedrock')).resolves.toMatchObject({
      auth: {},
      env: { AWS_PROFILE: 'test-profile' },
    });
    await saveCredential(modelRuntime, store, 'google-vertex', { type: 'api_key', key }, false);
    await expect(modelRuntime.getAuth('google-vertex')).resolves.toMatchObject({
      auth: { apiKey: key },
    });
    const file = path.join(dir, 'test-gcloud.json');
    await writeFile(file, '{}');
    await saveCredential(
      modelRuntime,
      store,
      'google-vertex',
      {
        type: 'api_key',
        env: {
          GOOGLE_APPLICATION_CREDENTIALS: file,
          GOOGLE_CLOUD_LOCATION: 'us-central1',
          GOOGLE_CLOUD_PROJECT: 'piarc-test',
        },
      },
      false,
    );
    await expect(modelRuntime.getAuth('google-vertex')).resolves.toMatchObject({
      auth: {},
      env: { GOOGLE_APPLICATION_CREDENTIALS: file, GOOGLE_CLOUD_PROJECT: 'piarc-test' },
    });
    expect(process.env.GOOGLE_APPLICATION_CREDENTIALS).not.toBe(file);
  });

  it.each(['ANTHROPIC_OAUTH_TOKEN', 'ANTHROPIC_AUTH_TOKEN'])(
    'rejects ambient %s at request time',
    async (name) => {
      vi.stubEnv(name, 'test-environment-token');
      const { modelRuntime } = await openWorkspace(dir, dir, new InMemoryCredentialStore());
      await expect(modelRuntime.getAuth('anthropic')).rejects.toMatchObject({
        kind: 'permissionDenied',
      });
    },
  );

  it('restores offline, contacts the configured catalog on enabling, and keeps a remote cached model offline', async () => {
    vi.stubEnv('PI_OFFLINE', undefined);
    const store = new InMemoryCredentialStore();
    await store.modify('anthropic', () => Promise.resolve({ type: 'api_key', key }));
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    const workspace = await openWorkspace(dir, dir, store, false, 'https://catalog.example.test');
    const model = workspace.modelRuntime.getModels('anthropic')[0];
    assert.isDefined(model);
    fetch.mockImplementation(() =>
      Promise.resolve(
        Response.json(
          { models: [{ ...model, id: 'cached-chat' }] },
          {
            headers: { 'last-modified': new Date(2100, 0, 1).toUTCString(), etag: '"test"' },
          },
        ),
      ),
    );
    expect(fetch).not.toHaveBeenCalled();
    await workspace.reload(true);
    expect(
      fetch.mock.calls.map(([url]) => (url instanceof Request ? url.url : url.toString())),
    ).toContainEqual(expect.stringContaining('/api/models/providers/anthropic'));
    expect(workspace.modelRuntime.getModel('anthropic', 'cached-chat')).toBeDefined();
    fetch.mockClear();
    const restarted = await openWorkspace(dir, dir, store, false, 'https://catalog.example.test');
    expect(restarted.modelRuntime.getModel('anthropic', 'cached-chat')).toBeDefined();
    vi.stubEnv('PI_CODING_AGENT_DIR', dir);
    const registry = new SessionRegistry({
      workspace: restarted,
      tools: { kind: 'pi-native' },
      isTrusted: () => Promise.resolve(false),
      log: () => undefined,
      sinkFor: () => ({
        event: () => undefined,
        delta: () => undefined,
        replaceable: () => undefined,
      }),
    });
    try {
      const original = { provider: model.provider, id: model.id };
      const selection = { provider: model.provider, id: 'cached-chat' };
      await registry.create(dir, original, 'offline-switch');
      await registry.setModel('offline-switch', selection, supportedEfforts(model)[0]);
      await expect(registry.models('offline-switch')).resolves.toMatchObject({ model: selection });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await registry.closeAll();
    }
  });
});
