// Model identity (model harness, ADR-0147): who trained a model and which release it is, read
// from the `provider/id` the catalog gives. Every per-model rule (edit format, tool profile,
// switch notes) matches on this identity instead of on raw ids, because one model reaches PiArc
// under many spellings: `claude-opus-4-8` from Anthropic, `claude-opus-4.8` from GitHub
// Copilot, `us.anthropic.claude-opus-4-8-v1:0` from Bedrock, `anthropic/claude-opus-4.8:batch`
// from OpenRouter, `zai-glm-5-3-flash` from Mistral, `qwen3p8` from Fireworks.
//
// The identity is a claim, not a guarantee: a custom endpoint names its models freely. `host`
// tells how far to trust it (a built-in provider's catalog entry, or an id the user typed for
// their own endpoint), and rules that depend on the vendor's training decide per host whether
// they apply (`providers/harness-policy.ts`).
import type { Api, Model } from '@earendil-works/pi-ai';

/** Where a model is served, by provider. */
export type ModelHost =
  /** The vendor's own API (Anthropic for Claude, DeepSeek for DeepSeek, ...). */
  | 'vendor'
  /** A subscription or coding plan reselling models (Copilot, Codex, Token Plans). */
  | 'subscription'
  /** A router or inference host serving many vendors' models. */
  | 'aggregator'
  /** A cloud platform (Bedrock, Vertex AI, Azure). */
  | 'cloud'
  /** An endpoint the user configured. */
  | 'custom'
  /** An endpoint on this machine (loopback address). */
  | 'local';

export interface ModelIdentity {
  /** Who trained the model, when recognized. */
  readonly vendor: string | undefined;
  /** The model line: `claude`, `gpt`, `o`, `gemini`, `glm`, `kimi`, `deepseek`, ... */
  readonly family: string | undefined;
  /** Release numbers after the family (`[4, 8]` for Claude Opus 4.8); empty when none. */
  readonly version: readonly number[];
  /** Other words of the name, in order: tier and variant (`opus`, `mini`, `codex`, `flash`). */
  readonly variants: readonly string[];
  /** A dated snapshot (`20251001`, `2507`), when the id names one. */
  readonly snapshot: string | undefined;
  /** The normalized name rules and logs show (`claude-opus-4.8`). */
  readonly name: string;
  readonly host: ModelHost;
}

type ModelRefLike = Pick<Model<Api>, 'provider' | 'id'> & {
  readonly baseUrl?: string | undefined;
};

/** Built-in providers by kind; any other built-in provider is an aggregator. */
const VENDOR_PROVIDERS = new Set([
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'zai',
  'moonshotai',
  'moonshotai-cn',
  'minimax',
  'minimax-cn',
  'xai',
  'xiaomi',
  'mistral',
  'ant-ling',
]);
const SUBSCRIPTION_PROVIDERS =
  /^(?:openai-codex|github-copilot|kimi-coding|zai-coding-cn|opencode-go|qwen-token-plan.*|xiaomi-token-plan.*)$/;
const CLOUD_PROVIDERS = new Set(['amazon-bedrock', 'google-vertex', 'azure']);

/** One model line: `pattern` matches the start of the normalized name and captures the rest;
 * with two groups, the first is a line word kept as the first variant (`devstral`). */
interface Family {
  readonly family: string;
  readonly vendor: string;
  readonly pattern: RegExp;
}

// Ordered: more specific names first. The capture group is the text after the family word.
const FAMILIES: readonly Family[] = [
  { family: 'claude', vendor: 'anthropic', pattern: /^claude(.*)$/ },
  { family: 'codex', vendor: 'openai', pattern: /^codex(.*)$/ },
  { family: 'gpt', vendor: 'openai', pattern: /^(?:chat)?gpt(.*)$/ },
  { family: 'o', vendor: 'openai', pattern: /^o(?=\d)(.*)$/ },
  { family: 'gemini', vendor: 'google', pattern: /^gemini(.*)$/ },
  { family: 'gemma', vendor: 'google', pattern: /^gemma(.*)$/ },
  { family: 'grok', vendor: 'xai', pattern: /^grok(.*)$/ },
  { family: 'glm', vendor: 'zhipu', pattern: /^(?:zai-)?glm(.*)$/ },
  { family: 'kimi', vendor: 'moonshot', pattern: /^kimi(?:-k)?(.*)$/ },
  { family: 'kimi', vendor: 'moonshot', pattern: /^k(\d.*)$/ },
  { family: 'deepseek', vendor: 'deepseek', pattern: /^deepseek(.*)$/ },
  { family: 'minimax', vendor: 'minimax', pattern: /^minimax(?:-m)?(.*)$/ },
  { family: 'qwen', vendor: 'alibaba', pattern: /^(?:qwen|qwq)(.*)$/ },
  { family: 'mimo', vendor: 'xiaomi', pattern: /^mimo(?:-v)?(.*)$/ },
  {
    family: 'mistral',
    vendor: 'mistral',
    pattern:
      /^(?:labs-|open-)?(mistral|ministral|magistral|devstral|codestral|pixtral|voxtral|mixtral|leanstral)(.*)$/,
  },
  { family: 'llama', vendor: 'meta', pattern: /^llama(.*)$/ },
  { family: 'nova', vendor: 'amazon', pattern: /^nova(.*)$/ },
  { family: 'nemotron', vendor: 'nvidia', pattern: /^nemotron(.*)$/ },
  { family: 'step', vendor: 'stepfun', pattern: /^step(?=-?\d)(.*)$/ },
  { family: 'seed', vendor: 'bytedance', pattern: /^(?:seed|doubao)(.*)$/ },
  { family: 'ling', vendor: 'antgroup', pattern: /^(?:ling|ring)(.*)$/ },
];

/** Bedrock prefixes: an inference profile region and the vendor (`us.anthropic.`). */
const BEDROCK_REGION = /^(?:us|eu|apac|au|jp|in|ca|sa|global|us-gov)\./;
const BEDROCK_VENDOR = /^([a-z0-9-]+)\.(.+)$/;

/** The name with routing decorations removed and versions written with dots. */
export function normalizeModelName(id: string): string {
  let name = id.trim().toLowerCase().replace(/^~/, '');
  // Catalog paths: `anthropic/claude-…`, `accounts/fireworks/models/qwen3p8`, `@cf/zai-org/…`.
  name = name.slice(name.lastIndexOf('/') + 1);
  // Bedrock: `us.anthropic.claude-…-v1:0`, `deepseek.v3-v1:0`.
  name = name.replace(BEDROCK_REGION, '');
  const bedrock = BEDROCK_VENDOR.exec(name);
  if (bedrock !== null && !/^\d/.test(bedrock[2] ?? '') && !/\d$/.test(bedrock[1] ?? '')) {
    const vendor = bedrock[1] ?? '';
    const rest = bedrock[2] ?? '';
    name = FAMILIES.some((f) => f.pattern.test(rest)) ? rest : `${vendor}-${rest}`;
  }
  name = name
    .replace(/-v\d+:\d+$/, '') // Bedrock revision (`-v1:0`; a bare `-v3` is a release)
    .replace(/@\d{6,8}$/, '') // Vertex AI snapshot
    .replace(/:(?:free|batch|beta|thinking|exacto|nitro|floor|online|extended|latest)$/, '')
    .replace(/-batch$/, '')
    .replace(/(\d)p(\d)/g, '$1.$2') // Fireworks writes 3.8 as 3p8
    .replace(/[_:]/g, '-'); // Ollama tags (`qwen3:32b`) and underscores separate words
  return name;
}

const SIZE = /^a?\d+(?:\.\d+)?[bkm]$/; // 235b, a22b, 80k
const DATE = /^(?:\d{8}|\d{4}|\d{6})$/; // 20251001, 2507, 1017, 202405

function parseRest(rest: string): {
  version: number[];
  variants: string[];
  snapshot: string | undefined;
} {
  // Dated snapshots written with dashes: 2024-08-06, 04-2026.
  let snapshot: string | undefined;
  const dated = /-(\d{4}-\d{2}-\d{2}|\d{2}-\d{4})(?=-|$)/.exec(rest);
  let text = rest;
  if (dated !== null) {
    snapshot = (dated[1] ?? '').replace(/-/g, '');
    text = text.replace(dated[0], '');
  }
  const words = text.split(/[-\s]+/).filter((w) => w !== '');
  const version: number[] = [];
  const variants: string[] = [];
  // Whether the previous word was part of the version.
  let inVersion = false;
  for (const word of words) {
    if (version.length === 0 && variants.length <= 1 && /^v?\d{1,3}(?:\.\d+)*$/.test(word)) {
      // Claude's old order puts the tier after the version (claude-3-5-sonnet), the new one
      // before it (claude-sonnet-4-5); a single word may precede the version either way.
      version.push(...word.replace(/^v/, '').split('.').map(Number));
      inVersion = true;
      continue;
    }
    if (inVersion && version.length < 3 && /^\d{1,2}$/.test(word)) {
      // `claude-opus-4-8`, `glm-5-2`, `mistral-large-4-0-8`: a dashed minor version.
      version.push(Number(word));
      continue;
    }
    inVersion = false;
    if (DATE.test(word) && word.length >= 4) {
      snapshot ??= word;
      continue;
    }
    if (SIZE.test(word)) continue;
    // `4o`, `4.1o`: GPT's omni suffix stays a variant after the version.
    const omni = /^(\d+(?:\.\d+)?)o$/.exec(word);
    if (omni !== null && version.length === 0) {
      version.push(...(omni[1] ?? '').split('.').map(Number));
      variants.push('o');
      continue;
    }
    variants.push(word);
  }
  return { version, variants, snapshot };
}

function hostOf(model: ModelRefLike, builtin: (provider: string) => boolean): ModelHost {
  const { provider } = model;
  if (!builtin(provider)) {
    return isLoopback(model.baseUrl) ? 'local' : 'custom';
  }
  if (VENDOR_PROVIDERS.has(provider)) return 'vendor';
  if (SUBSCRIPTION_PROVIDERS.test(provider)) return 'subscription';
  if (CLOUD_PROVIDERS.has(provider)) return 'cloud';
  return 'aggregator';
}

/** Whether `url` points at this machine. */
export function isLoopback(url: string | undefined): boolean {
  if (url === undefined) return false;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '[::1]' ||
    host === '::1' ||
    /^127(?:\.\d{1,3}){3}$/.test(host) ||
    host === '0.0.0.0'
  );
}

/**
 * The identity of `model`. `builtin` tells whether a provider id is one of Pi's built-in
 * providers (the catalog's own entries); other providers are endpoints the user configured.
 */
export function identify(
  model: ModelRefLike,
  builtin: (provider: string) => boolean,
): ModelIdentity {
  const name = normalizeModelName(model.id);
  const host = hostOf(model, builtin);
  for (const { family, vendor, pattern } of FAMILIES) {
    const match = pattern.exec(name);
    if (match === null) continue;
    const line = match.length > 2 ? match[1] : undefined;
    const parsed = parseRest((line === undefined ? match[1] : match[2]) ?? '');
    return {
      vendor,
      family,
      version: parsed.version,
      variants: line === undefined ? parsed.variants : [line, ...parsed.variants],
      snapshot: parsed.snapshot,
      name,
      host,
    };
  }
  return {
    vendor: undefined,
    family: undefined,
    version: [],
    variants: [],
    snapshot: undefined,
    name,
    host,
  };
}

/** `a` compared to `b` release by release (missing parts count as 0). */
export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** A short label for logs and the settings window: `claude-opus 4.8 (vendor)`. */
export function describeIdentity(identity: ModelIdentity): string {
  if (identity.family === undefined) return `${identity.name} (unrecognized, ${identity.host})`;
  const version = identity.version.length === 0 ? '' : ` ${identity.version.join('.')}`;
  const variants = identity.variants.length === 0 ? '' : ` ${identity.variants.join(' ')}`;
  return `${identity.family}${version}${variants} (${identity.host})`;
}
