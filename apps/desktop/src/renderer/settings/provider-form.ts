// Provider metadata is public. A credential entered in the form travels separately to Core
// and is never returned when editing an existing provider.
import type { MessageId } from '../../shared/i18n/index.js';

export const KINDS = ['builtin', 'cloud', 'custom', 'local'] as const;
export const APIS = ['openai-completions', 'anthropic-messages', 'openai-responses'] as const;
export type Kind = (typeof KINDS)[number];
type Api = (typeof APIS)[number];
export type Auth = 'bearer' | 'profile' | 'apiKey' | 'adc' | 'serviceAccount';
/** The built-in providers that are cloud platforms (kind `cloud`). */
export const CLOUD_PROVIDERS: readonly string[] = ['amazon-bedrock', 'google-vertex'];

export interface Provider {
  id: string;
  kind: Kind;
  api?: Api;
  models?: string[];
  baseUrl?: string;
  region?: string;
  project?: string;
  auth?: Auth;
  profile?: string;
  credentialPath?: string;
  hasCredential: boolean;
}

/** A provider with sign-in (T29). */
export interface LoginProvider {
  id: string;
  name: string;
  label: string;
  subscription: boolean;
  signedIn: boolean;
  /** Who is signed in (ADR-0083): an email or a user name, when the credential tells. */
  account?: string;
}

/** A signed-in account of a provider (ADR-0083); one per provider is in use. */
export interface Account {
  provider: string;
  id: string;
  label?: string;
  active: boolean;
}

/** The answer of a connection test (ADR-0083). */
export interface TestResult {
  ok: boolean;
  model?: string;
  latencyMs?: number;
  message?: string;
  network: boolean;
}

/** A configured model with the catalog's values (T29). */
export interface CatalogEntry {
  provider: string;
  id: string;
  name: string;
  contextWindow: number;
  vision: boolean;
  efforts: string[];
  toolReliability: string;
  /** The provider's own web search serves WebSearch (T38). */
  serverContextEdits?: ('clearTools' | 'compact')[];
  nativeWebSearch?: boolean;
  /** Meets the Auto mode reviewer bar (T46). */
  reviewer?: boolean;
  /** The Edit tool's input format in effect (ADR-0146); absent: exact replacement. */
  editFormat?: EditFormatChoice;
  /** Largest response in tokens. */
  maxOutput?: number;
  /** How the harness adapts to the model (ADR-0147). */
  harness?: ModelHarness;
}

/** One harness decision (ADR-0147): the value and where it came from. */
export interface HarnessDecision {
  dimension: string;
  value: string;
  source: string;
  rule?: string;
  validation?: 'measured' | 'documented' | 'reference' | 'inferred';
}

/** The model harness of a catalog entry (ADR-0147). */
export interface ModelHarness {
  identity: { vendor?: string; family?: string; version?: string; name: string; host: string };
  decisions: HarnessDecision[];
}

/** The decision of `dimension` in `entry`'s harness, if reported. */
export function harnessDecision(
  entry: CatalogEntry,
  dimension: string,
): HarnessDecision | undefined {
  return entry.harness?.decisions.find((d) => d.dimension === dimension);
}

/** The Edit tool's input formats (ADR-0146). */
export type EditFormatChoice = 'replace' | 'anchored' | 'patch';

/** The user's settings for one model (T29). */
export interface ModelOverride {
  serverContextEdit?: 'clearTools' | 'compact';
  displayName?: string;
  contextWindow?: number;
  vision?: boolean;
  defaultEffort?: string;
  toolProfile?: 'default' | 'conservative';
  /** Whether the provider's own web search serves WebSearch (T38). */
  nativeWebSearch?: boolean;
  /** The Edit tool's input format (ADR-0146); absent: the model's default. */
  editFormat?: EditFormatChoice;
  /** A custom endpoint's model reasons (ADR-0147); absent: Pi's catalog value. */
  reasoning?: boolean;
  /** A custom endpoint's largest response in tokens (ADR-0147). */
  maxOutput?: number;
}

export interface ProviderSettings {
  providers: Provider[];
  builtinProviders: { id: string; name: string }[];
  catalogRefresh: boolean;
  loginProviders: LoginProvider[];
  catalogModels: CatalogEntry[];
  models: Record<string, ModelOverride>;
  auxiliary: { provider: string; id: string } | null;
  /** The auxiliary model as an alias (T31). */
  auxiliaryAlias: string | null;
  /** The vision model (ADR-0147): describes images for models that take none. */
  vision: { provider: string; id: string } | null;
  /** The user's model alias table: alias → `<provider>/<model id>` (T31). */
  aliases: Record<string, string>;
  /** Providers turned off (ADR-0083). */
  disabled: string[];
  /** Signed-in accounts (ADR-0083). */
  accounts: Account[];
}

/** What the settings send to `setModelPreferences`: the whole preferences with `change` applied
 * (Core replaces them all, so every save carries the auxiliary model, the alias table and the
 * vision model). */
export function preferencesJson(
  settings: Pick<
    ProviderSettings,
    'models' | 'auxiliary' | 'auxiliaryAlias' | 'aliases' | 'vision'
  >,
  change: Partial<
    Pick<ProviderSettings, 'models' | 'auxiliary' | 'auxiliaryAlias' | 'aliases' | 'vision'>
  > = {},
): string {
  const next = { ...settings, ...change };
  return JSON.stringify({
    models: next.models,
    ...(next.auxiliaryAlias === null
      ? next.auxiliary === null
        ? {}
        : { auxiliary: next.auxiliary }
      : { auxiliaryAlias: next.auxiliaryAlias }),
    aliases: next.aliases,
    ...(next.vision === null ? {} : { vision: next.vision }),
  });
}

/** The aliases in the order the settings page lists them (T31). */
export const MODEL_ALIASES = ['fast', 'balanced', 'strong', 'haiku', 'sonnet', 'opus'] as const;

/** The tier an alias follows when it is not set on its own. */
export const ALIAS_FOLLOWS: Readonly<Partial<Record<string, string>>> = {
  haiku: 'fast',
  sonnet: 'balanced',
  opus: 'strong',
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function validProvider(value: unknown): value is Provider {
  return (
    record(value) &&
    typeof value.id === 'string' &&
    KINDS.some((kind) => kind === value.kind) &&
    typeof value.hasCredential === 'boolean' &&
    (value.api === undefined || APIS.some((api) => api === value.api)) &&
    (value.auth === undefined ||
      ['bearer', 'profile', 'apiKey', 'adc', 'serviceAccount'].some(
        (auth) => auth === value.auth,
      )) &&
    (value.models === undefined ||
      (Array.isArray(value.models) && value.models.every((m: unknown) => typeof m === 'string'))) &&
    ['baseUrl', 'region', 'project', 'profile', 'credentialPath'].every(
      (k) => value[k] === undefined || typeof value[k] === 'string',
    )
  );
}

export function parseSettings(text: string): ProviderSettings {
  const value: unknown = JSON.parse(text);
  if (
    typeof value !== 'object' ||
    value === null ||
    !('providers' in value) ||
    !Array.isArray(value.providers) ||
    !('catalogRefresh' in value) ||
    typeof value.catalogRefresh !== 'boolean' ||
    !('builtinProviders' in value) ||
    !Array.isArray(value.builtinProviders) ||
    !value.providers.every(validProvider) ||
    !value.builtinProviders.every(
      (p: unknown) => record(p) && typeof p.id === 'string' && typeof p.name === 'string',
    )
  ) {
    throw new Error('Invalid provider settings');
  }
  const extra = value as Record<string, unknown>;
  const list = (key: string, valid: (v: unknown) => boolean): unknown[] => {
    const items = extra[key];
    return Array.isArray(items) ? items.filter(valid) : [];
  };
  const models = record(extra.models) ? extra.models : {};
  const auxiliary = extra.auxiliary;
  const known = value as Pick<ProviderSettings, 'providers' | 'builtinProviders'>;
  return {
    providers: known.providers,
    builtinProviders: known.builtinProviders,
    catalogRefresh: value.catalogRefresh,
    loginProviders: list(
      'loginProviders',
      (p) =>
        record(p) &&
        typeof p.id === 'string' &&
        typeof p.name === 'string' &&
        typeof p.label === 'string' &&
        typeof p.signedIn === 'boolean' &&
        (p.account === undefined || typeof p.account === 'string'),
    ) as LoginProvider[],
    catalogModels: list(
      'catalogModels',
      (m) =>
        record(m) &&
        typeof m.provider === 'string' &&
        typeof m.id === 'string' &&
        typeof m.name === 'string' &&
        typeof m.contextWindow === 'number' &&
        typeof m.vision === 'boolean' &&
        Array.isArray(m.efforts),
    ) as CatalogEntry[],
    models: models as Record<string, ModelOverride>,
    auxiliary:
      record(auxiliary) &&
      typeof auxiliary.provider === 'string' &&
      typeof auxiliary.id === 'string'
        ? { provider: auxiliary.provider, id: auxiliary.id }
        : null,
    vision:
      record(extra.vision) &&
      typeof extra.vision.provider === 'string' &&
      typeof extra.vision.id === 'string'
        ? { provider: extra.vision.provider, id: extra.vision.id }
        : null,
    auxiliaryAlias:
      typeof extra.auxiliaryAlias === 'string' &&
      (MODEL_ALIASES as readonly string[]).includes(extra.auxiliaryAlias)
        ? extra.auxiliaryAlias
        : null,
    disabled: list('disabled', (id) => typeof id === 'string') as string[],
    accounts: list(
      'accounts',
      (a) =>
        record(a) &&
        typeof a.provider === 'string' &&
        typeof a.id === 'string' &&
        (a.label === undefined || typeof a.label === 'string'),
    ).map((a) => {
      const account = a as Record<string, unknown>;
      return {
        provider: String(account.provider),
        id: String(account.id),
        ...(typeof account.label === 'string' ? { label: account.label } : {}),
        active: account.active === true,
      };
    }),
    aliases: record(extra.aliases)
      ? Object.fromEntries(
          Object.entries(extra.aliases).filter(
            (entry): entry is [string, string] =>
              (MODEL_ALIASES as readonly string[]).includes(entry[0]) &&
              typeof entry[1] === 'string',
          ),
        )
      : {},
  };
}

export interface Form {
  kind: Kind;
  id: string;
  api: Api;
  models: string;
  baseUrl: string;
  region: string;
  project: string;
  key: string;
  removeKey: boolean;
  profile: string;
  credentialPath: string;
  auth: Auth;
}

export function makeForm(p?: Provider): Form {
  return {
    kind: p?.kind ?? 'custom',
    id: p?.id ?? '',
    api: p?.api ?? 'openai-completions',
    models: p?.models?.join('\n') ?? '',
    baseUrl: p?.baseUrl ?? '',
    region: p?.region ?? '',
    project: p?.project ?? '',
    key: '',
    removeKey: false,
    profile: p?.profile ?? '',
    credentialPath: p?.credentialPath ?? '',
    auth: p?.auth ?? (p?.id === 'amazon-bedrock' ? 'bearer' : 'apiKey'),
  };
}

export function hasEndpoint(kind: Kind): boolean {
  return kind === 'custom' || kind === 'local';
}

export function takesKey(form: Form): boolean {
  return form.kind !== 'cloud' || form.auth === 'bearer' || form.auth === 'apiKey';
}

export function entries(form: Form): string[] {
  return form.models
    .split(/\r?\n/u)
    .map((id) => id.trim())
    .filter(Boolean);
}

function validUrl(form: Form, keyed: boolean): boolean {
  try {
    if (!/^https?:\/\//u.test(form.baseUrl) || /\s|[?#\\]/u.test(form.baseUrl)) return false;
    const url = new URL(form.baseUrl);
    if (url.username || url.password) return false;
    if (url.protocol === 'https:') return true;
    const loopback =
      url.hostname === 'localhost' ||
      url.hostname === '[::1]' ||
      /^127(?:\.[0-9]{1,3}){3}$/u.test(url.hostname);
    return url.protocol === 'http:' && (!keyed || loopback);
  } catch {
    return false;
  }
}

export function fieldErrors(
  form: Form,
  settings: ProviderSettings,
  original?: Provider,
): Partial<Record<keyof Form, MessageId>> {
  const errors: Partial<Record<keyof Form, MessageId>> = {};
  const endpoint = hasEndpoint(form.kind);
  const existingKey =
    original?.hasCredential === true && takesKey(makeForm(original)) && !form.removeKey;
  const keyed = Boolean(form.key) || existingKey;
  if (
    !/^[a-z0-9][a-z0-9._-]{0,95}$/u.test(form.id) ||
    (original === undefined && settings.providers.some((p) => p.id === form.id)) ||
    (endpoint && settings.builtinProviders.some((p) => p.id === form.id))
  ) {
    errors.id = 'providers.error.id';
  }
  if (endpoint) {
    if (!validUrl(form, keyed)) errors.baseUrl = 'providers.error.url';
    const models = entries(form);
    if (
      models.length === 0 ||
      models.length > 512 ||
      models.some((id) => id.length > 512 || /\p{Cc}/u.test(id)) ||
      new Set(models).size !== models.length
    )
      errors.models = 'providers.error.models';
    if (
      existingKey &&
      !form.key &&
      (form.baseUrl !== original.baseUrl || form.api !== original.api)
    ) {
      errors.key = 'providers.error.reenter';
    }
  } else if (!settings.builtinProviders.some((p) => p.id === form.id)) {
    errors.id = 'providers.error.provider';
  }
  if (takesKey(form)) {
    if (
      (!endpoint && !keyed) ||
      form.key.trim() !== form.key ||
      /\p{Cc}/u.test(form.key) ||
      form.key.length > 32768
    )
      errors.key = 'providers.error.key';
    if (form.key.includes('sk-ant-oat')) errors.key = 'providers.error.subscription';
  } else if (form.auth === 'profile') {
    if (!form.profile.trim()) errors.profile = 'providers.required';
  } else {
    if (!form.project.trim()) errors.project = 'providers.required';
    if (!form.region.trim()) errors.region = 'providers.required';
    if (form.auth === 'serviceAccount' && !form.credentialPath.trim())
      errors.credentialPath = 'providers.required';
  }
  return errors;
}

export function configOf(form: Form): Omit<Provider, 'hasCredential'> {
  const config: Omit<Provider, 'hasCredential'> = { id: form.id, kind: form.kind };
  if (hasEndpoint(form.kind))
    return { ...config, baseUrl: form.baseUrl, api: form.api, models: entries(form) };
  if (form.kind !== 'cloud') return config;
  config.auth = form.auth;
  if (form.region.trim() && form.auth !== 'apiKey') config.region = form.region.trim();
  if (form.auth === 'profile') config.profile = form.profile.trim();
  if (form.auth === 'adc' || form.auth === 'serviceAccount') config.project = form.project.trim();
  if (form.auth === 'serviceAccount') config.credentialPath = form.credentialPath.trim();
  return config;
}

/** Core's answer of `testProvider` (ADR-0083). */
export function parseTestResult(text: string): TestResult {
  const value: unknown = JSON.parse(text);
  if (!record(value) || typeof value.ok !== 'boolean') throw new Error('Invalid test result');
  return {
    ok: value.ok,
    ...(typeof value.model === 'string' ? { model: value.model } : {}),
    ...(typeof value.latencyMs === 'number' ? { latencyMs: value.latencyMs } : {}),
    ...(typeof value.message === 'string' ? { message: value.message } : {}),
    network: value.network === true,
  };
}

/** Core's answer of `discoverModels` (ADR-0083): the model ids. */
export function parseDiscovered(text: string): string[] {
  const value: unknown = JSON.parse(text);
  if (!record(value) || !Array.isArray(value.models)) throw new Error('Invalid model list');
  return value.models.filter((id): id is string => typeof id === 'string');
}

/** The model list text with `id` added (at the end) or removed. */
export function withModel(models: string, id: string, on: boolean): string {
  const ids = models
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const rest = ids.filter((existing) => existing !== id);
  return (on ? [...rest, id] : rest).join('\n');
}

/** The accounts grouped by provider, the one in use first (ADR-0083). */
export function accountsByProvider(accounts: readonly Account[]): Map<string, Account[]> {
  const groups = new Map<string, Account[]>();
  for (const account of accounts) {
    const group = groups.get(account.provider) ?? [];
    group.push(account);
    groups.set(account.provider, group);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => Number(b.active) - Number(a.active));
  }
  return groups;
}
