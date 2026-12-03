// The renderer and native confirmation describe the same Core-owned plan revision.
import type { Translator } from './i18n/index.js';

const states = [
  'pending',
  'reconsidered',
  'declined',
  'succeeded',
  'failed',
  'changed',
  'expired',
  'blocked',
  'unknown',
  'dispatching',
  'unavailable',
] as const;
const routes = ['direct', 'system', 'manual', 'unavailable'] as const;
const stages = [
  'proxy',
  'tls',
  'download',
  'integrity',
  'archive',
  'publish',
  'activation',
  'cancelled',
  'disk',
  'diskFull',
  'conflict',
] as const;

interface CommonPlan {
  id: string;
  fingerprint: string;
  directory: string;
  purpose: string;
  program: string;
  version: string;
  platform: string;
  status: (typeof states)[number];
  ready: boolean;
  expiresAt: number;
}

interface Distribution {
  source: string;
  host: string;
  archive: 'tar.gz' | 'zip';
  size: number;
  sha256: string;
  destination: string;
  route: (typeof routes)[number];
}

export type Preparation = CommonPlan &
  (
    | { action: 'gitInit' }
    | { action: 'obtainGit'; system: 'mac' | 'windows'; stillMissing: boolean }
    | {
        action: 'installWheel';
        wheel: { name: string; source: string; sha256: string; interpreter: string };
      }
    | {
        action: 'installNode';
        distribution: Distribution;
        failureStage?: (typeof stages)[number];
        observedInstalled?: boolean;
      }
  );
export type NodePlan = Extract<Preparation, { action: 'installNode' }>;
export type WheelPlan = Extract<Preparation, { action: 'installWheel' }>;

export const gitInstallGuides = {
  mac: 'https://git-scm.com/install/mac',
  windows: 'https://git-scm.com/install/windows',
} as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Each consumer supplies its platform URL API. This shared project has no Node or DOM types.
interface UrlApi {
  parse(source: string): {
    protocol: string;
    username: string;
    password: string;
    search: string;
    hash: string;
    host: string;
    href: string;
  } | null;
}

function distributionOf(value: unknown, urls: UrlApi): Distribution | undefined {
  if (!record(value)) return undefined;
  const { source, archive, size, sha256, destination } = value;
  const route = routes.find((entry) => entry === value.route);
  if (
    !route ||
    (archive !== 'tar.gz' && archive !== 'zip') ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    typeof sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(sha256) ||
    typeof destination !== 'string' ||
    !destination ||
    typeof source !== 'string'
  )
    return undefined;
  const url = urls.parse(source);
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    return undefined;
  return { source: url.href, host: url.host, archive, size, sha256, destination, route };
}

/** A null reply means there is no card. An unrecognized or incomplete plan cannot be approved. */
export function preparationOf(row: unknown, urls: UrlApi): Preparation | null | undefined {
  if (row === null) return null;
  if (!record(row)) return undefined;
  const { id, fingerprint, directory, purpose, program, version, platform, expiresAt, ready } = row;
  const status = states.find((entry) => entry === row.status);
  if (
    !status ||
    typeof id !== 'string' ||
    typeof fingerprint !== 'string' ||
    typeof directory !== 'string' ||
    typeof purpose !== 'string' ||
    typeof program !== 'string' ||
    typeof version !== 'string' ||
    typeof platform !== 'string' ||
    typeof expiresAt !== 'number' ||
    !Number.isFinite(expiresAt) ||
    typeof ready !== 'boolean'
  )
    return undefined;
  const common = {
    id,
    fingerprint,
    directory,
    purpose,
    program,
    version,
    platform,
    expiresAt,
    ready,
    status,
  };
  if (row.action === 'gitInit') return { ...common, action: 'gitInit' };
  if (row.action === 'obtainGit') {
    const system = platform.startsWith('macos/')
      ? 'mac'
      : platform.startsWith('windows/')
        ? 'windows'
        : undefined;
    return system
      ? { ...common, action: 'obtainGit', system, stillMissing: row.reason === 'gitStillMissing' }
      : undefined;
  }
  if (row.action === 'installWheel') {
    if (!record(row.wheel)) return undefined;
    const { name, source, sha256, interpreter } = row.wheel;
    if (
      typeof name !== 'string' ||
      !name ||
      typeof source !== 'string' ||
      !source ||
      source.includes('://') ||
      typeof interpreter !== 'string' ||
      !interpreter ||
      typeof sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(sha256)
    )
      return undefined;
    return { ...common, action: 'installWheel', wheel: { name, source, sha256, interpreter } };
  }
  if (row.action !== 'installNode') return undefined;
  const distribution = distributionOf(row.distribution, urls);
  if (!distribution) return undefined;
  const stage = stages.find((s) => s === row.reason);
  return {
    ...common,
    action: 'installNode',
    distribution,
    ...(stage ? { failureStage: stage } : {}),
    ...(typeof row.observedInstalled === 'boolean'
      ? { observedInstalled: row.observedInstalled }
      : {}),
  };
}

export function preparationTitle(plan: Preparation, t: Translator['t']): string {
  switch (plan.action) {
    case 'obtainGit':
      return t('preparation.gitSetup.title');
    case 'installWheel':
      return t('preparation.wheel.title', { name: plan.wheel.name, version: plan.version });
    case 'installNode':
      return t('preparation.node.title', { version: plan.version });
    case 'gitInit':
      return t('preparation.title');
  }
}

export function archiveSummary(plan: NodePlan, t: Translator['t']): string {
  const { host, archive, size } = plan.distribution;
  return t('preparation.node.archive', { host, archive, bytes: size, platform: plan.platform });
}
