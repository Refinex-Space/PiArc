import type { EnvironmentOwner } from './environments.js';

export interface ResourceTarget {
  readonly workspace: string;
  readonly fingerprint: string;
  readonly owner: EnvironmentOwner;
  readonly environment: string;
  readonly environmentRevision: number;
}
export interface ResourceFields {
  readonly name: string;
  readonly alias: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly agentAccess: boolean;
}
export const RESOURCE_TYPES = [
  'mysql',
  'oracle',
  'redis',
  'elasticsearch',
  'http',
  'nacos',
  'custom',
] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];
export function isResourceType(v: unknown): v is ResourceType {
  return RESOURCE_TYPES.some((kind) => kind === v);
}
export function sqlResource(kind: ResourceType) {
  return kind === 'mysql' || kind === 'oracle';
}
export interface ResourceSettings {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly developmentPlaintext: boolean;
  readonly ca?: string;
  readonly objects?: readonly string[];
  readonly tables?: readonly string[];
  readonly allowWrites?: boolean;
}
export interface ResourceRow {
  readonly id: string;
  readonly revision: number;
  readonly kind: ResourceType;
  readonly expiresInMs?: number;
  readonly localResult?: string;
  readonly productionWindowOpen: boolean;
  readonly fields: ResourceFields;
  readonly config: ResourceSettings;
  readonly hasSecret: boolean;
  readonly lastCheck: string | null;
  readonly checkedAt: number | null;
}
export type ResourceEdit =
  | {
      readonly op: 'create';
      readonly kind: ResourceType;
      readonly fields: ResourceFields;
      readonly config: ResourceSettings;
    }
  | {
      readonly op: 'update';
      readonly kind: ResourceType;
      readonly id: string;
      readonly revision: number;
      readonly fields: ResourceFields;
      readonly config: ResourceSettings;
    }
  | {
      readonly op: 'productionWindow';
      readonly id: string;
      readonly revision: number;
      readonly open: boolean;
    }
  | { readonly op: 'delete'; readonly id: string; readonly revision: number };
// Older callers created MySQL resources before the kind discriminator existed.
export type ResourceEditInput =
  | ResourceEdit
  | (Omit<Extract<ResourceEdit, { op: 'create' }>, 'kind'> & { kind?: undefined })
  | (Omit<Extract<ResourceEdit, { op: 'update' }>, 'kind'> & { kind?: undefined });
export type ResourceAction = 'replace' | 'clear' | 'check' | 'viewResult' | 'history';
export function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function text(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length <= max && !v.includes('\0');
}
export function uuid(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(v)
  );
}
export function revision(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}
export function targetOf(v: unknown): ResourceTarget {
  if (
    !record(v) ||
    !text(v.workspace, 4096) ||
    typeof v.fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(v.fingerprint) ||
    !uuid(v.environment) ||
    !revision(v.environmentRevision) ||
    !record(v.owner) ||
    !uuid(v.owner.id) ||
    !revision(v.owner.revision)
  )
    throw new TypeError('Invalid environment binding');
  return {
    workspace: v.workspace,
    fingerprint: v.fingerprint,
    environment: v.environment,
    environmentRevision: v.environmentRevision,
    owner: { id: v.owner.id, revision: v.owner.revision },
  };
}
function fieldsOf(v: unknown): ResourceFields {
  if (
    !record(v) ||
    !text(v.name, 192) ||
    !text(v.alias, 64) ||
    !text(v.description, 4096) ||
    typeof v.enabled !== 'boolean' ||
    typeof v.agentAccess !== 'boolean'
  )
    throw new TypeError('Invalid resource metadata');
  return {
    name: v.name,
    alias: v.alias,
    description: v.description,
    enabled: v.enabled,
    agentAccess: v.agentAccess,
  };
}
function configOf(kind: ResourceType, v: unknown): ResourceSettings {
  if (
    !record(v) ||
    !text(v.host, 253) ||
    !text(v.database, 256) ||
    !text(v.user, 256) ||
    typeof v.port !== 'number' ||
    !Number.isInteger(v.port) ||
    (kind === 'custom' ? v.port !== 0 : v.port < 1) ||
    v.port > 65535 ||
    typeof v.developmentPlaintext !== 'boolean' ||
    !(v.ca === undefined || text(v.ca, 65536))
  )
    throw new TypeError('Invalid resource connection');
  const objects: unknown = v.objects;
  if (
    objects !== undefined &&
    (!Array.isArray(objects) ||
      objects.length > 128 ||
      !objects.every((s: unknown) => text(s, 260)))
  )
    throw new TypeError('Invalid resource scope');
  const tables = v.tables;
  if (
    tables !== undefined &&
    (!Array.isArray(tables) ||
      tables.length > 128 ||
      !tables.every(
        (s: unknown): s is string =>
          typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(s),
      ))
  )
    throw new TypeError('Invalid resource table scope');
  if (v.allowWrites !== undefined && typeof v.allowWrites !== 'boolean')
    throw new TypeError('Invalid resource write scope');
  return {
    ...(Array.isArray(objects)
      ? { objects: objects.filter((s: unknown): s is string => typeof s === 'string') }
      : {}),
    ...(Array.isArray(tables)
      ? { tables: tables.filter((s: unknown): s is string => typeof s === 'string') }
      : {}),
    ...(typeof v.allowWrites === 'boolean' ? { allowWrites: v.allowWrites } : {}),
    host: v.host,
    port: v.port,
    database: v.database,
    user: v.user,
    developmentPlaintext: v.developmentPlaintext,
    ...(v.ca ? { ca: v.ca } : {}),
  };
}
export function resourceEdit(raw: unknown): ResourceEdit {
  if (!record(raw)) throw new TypeError('Invalid resource edit');
  const kind: unknown = raw.kind === undefined ? 'mysql' : raw.kind;
  if (!isResourceType(kind)) throw new TypeError('Invalid resource kind');
  if (raw.op === 'create')
    return { op: raw.op, kind, fields: fieldsOf(raw.fields), config: configOf(kind, raw.config) };
  if (uuid(raw.id) && revision(raw.revision)) {
    if (raw.op === 'productionWindow' && typeof raw.open === 'boolean')
      return { op: raw.op, id: raw.id, revision: raw.revision, open: raw.open };
    if (raw.op === 'delete') return { op: raw.op, id: raw.id, revision: raw.revision };
    if (raw.op === 'update')
      return {
        op: raw.op,
        kind,
        id: raw.id,
        revision: raw.revision,
        fields: fieldsOf(raw.fields),
        config: configOf(kind, raw.config),
      };
  }
  throw new TypeError('Invalid resource operation');
}
export function resourceRows(json: string): ResourceRow[] {
  const values: unknown = JSON.parse(json);
  if (!Array.isArray(values)) throw new TypeError('Invalid resource list');
  return values.map((v: unknown) => {
    if (
      !record(v) ||
      !uuid(v.id) ||
      !revision(v.revision) ||
      !isResourceType(v.kind) ||
      typeof v.hasSecret !== 'boolean' ||
      !(v.lastCheck === null || text(v.lastCheck, 100)) ||
      !(v.checkedAt === null || typeof v.checkedAt === 'number')
    )
      throw new TypeError('Invalid resource');
    return {
      id: v.id,
      revision: v.revision,
      kind: v.kind,
      ...(typeof v.expiresInMs === 'number' && Number.isFinite(v.expiresInMs)
        ? { expiresInMs: v.expiresInMs }
        : {}),
      ...(uuid(v.localResult) ? { localResult: v.localResult } : {}),
      productionWindowOpen: v.productionWindowOpen === true,
      hasSecret: v.hasSecret,
      fields: fieldsOf(v.fields),
      config: configOf(v.kind, v.config),
      lastCheck: v.lastCheck,
      checkedAt: v.checkedAt,
    };
  });
}
