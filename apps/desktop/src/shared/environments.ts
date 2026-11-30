// The trusted settings catalog. This surface accepts environment metadata only.
export const ENVIRONMENT_KINDS = [
  'local',
  'development',
  'test',
  'staging',
  'production',
  'custom',
] as const;
export type EnvironmentKind = (typeof ENVIRONMENT_KINDS)[number];
export interface EnvironmentOwner {
  readonly id: string;
  readonly revision: number;
}
export interface EnvironmentFields {
  readonly name: string;
  readonly description: string;
  readonly kind: EnvironmentKind;
  readonly enabled: boolean;
  readonly isDefault: boolean;
  readonly position: number;
}
export interface EnvironmentRow extends EnvironmentFields, EnvironmentOwner {
  readonly workspaceId: string;
}
export type EnvironmentEdit =
  | { readonly op: 'create'; readonly fields: EnvironmentFields }
  | {
      readonly op: 'update';
      readonly id: string;
      readonly revision: number;
      readonly fields: EnvironmentFields;
    }
  | { readonly op: 'delete'; readonly id: string; readonly revision: number }
  | { readonly op: 'reassociate'; readonly source: EnvironmentOwner };
export interface CatalogChange {
  readonly fingerprint: string;
  readonly owner: EnvironmentOwner | null;
  readonly edit: EnvironmentEdit;
}
export type EnvironmentCatalog =
  | {
      readonly status: 'ready';
      readonly owner: EnvironmentOwner | null;
      readonly environments: readonly EnvironmentRow[];
    }
  | { readonly status: 'detached' | 'unknownWorkspace' };
export interface CatalogSnapshot {
  readonly fingerprint: string;
  readonly catalog: EnvironmentCatalog;
}
export interface DetachedOwner {
  readonly path: string;
  readonly owner: EnvironmentOwner;
}

function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function revision(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}
function uuid(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(v)
  );
}
function owner(v: unknown): v is EnvironmentOwner {
  return record(v) && uuid(v.id) && revision(v.revision);
}
function stamp(v: unknown): v is string {
  return typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v);
}
function fields(v: unknown): v is EnvironmentFields {
  return (
    record(v) &&
    typeof v.name === 'string' &&
    v.name.trim() === v.name &&
    v.name.length > 0 &&
    Array.from(v.name).length <= 96 &&
    !Array.from(v.name).some(
      (c) => c.charCodeAt(0) < 32 || (c.charCodeAt(0) >= 127 && c.charCodeAt(0) <= 159),
    ) &&
    typeof v.description === 'string' &&
    Array.from(v.description).length <= 2048 &&
    !v.description.includes('\0') &&
    ENVIRONMENT_KINDS.some((k) => k === v.kind) &&
    typeof v.enabled === 'boolean' &&
    typeof v.isDefault === 'boolean' &&
    (!v.isDefault || (v.enabled && (v.kind === 'local' || v.kind === 'development'))) &&
    typeof v.position === 'number' &&
    Number.isInteger(v.position) &&
    v.position >= -2147483648 &&
    v.position <= 2147483647
  );
}
function row(v: unknown): v is EnvironmentRow {
  return record(v) && uuid(v.workspaceId) && owner(v) && fields(v);
}

export function parseCatalog(text: string): CatalogSnapshot {
  const v: unknown = JSON.parse(text);
  if (record(v) && stamp(v.fingerprint) && record(v.catalog)) {
    const c = v.catalog;
    if (c.status === 'unknownWorkspace' || c.status === 'detached')
      return { fingerprint: v.fingerprint, catalog: { status: c.status } };
    if (
      c.status === 'ready' &&
      (c.owner === null || owner(c.owner)) &&
      Array.isArray(c.environments) &&
      c.environments.every(row) &&
      c.environments.every((r) => r.workspaceId === (c.owner as EnvironmentOwner | null)?.id)
    ) {
      return {
        fingerprint: v.fingerprint,
        catalog: { status: c.status, owner: c.owner, environments: c.environments },
      };
    }
  }
  throw new TypeError('Invalid environment catalog');
}
export function parseDetached(text: string): DetachedOwner[] {
  const v: unknown = JSON.parse(text);
  if (
    !Array.isArray(v) ||
    !v.every(
      (r: unknown): r is DetachedOwner => record(r) && typeof r.path === 'string' && owner(r.owner),
    )
  )
    throw new TypeError('Invalid detached workspace list');
  return v;
}
export function catalogChange(v: unknown): CatalogChange {
  if (
    !record(v) ||
    !stamp(v.fingerprint) ||
    !(v.owner === null || owner(v.owner)) ||
    !record(v.edit)
  )
    throw new TypeError('Invalid environment change');
  const e = v.edit;
  const base = { fingerprint: v.fingerprint, owner: v.owner };
  if (e.op === 'reassociate' && owner(e.source))
    return { ...base, edit: { op: e.op, source: e.source } };
  if (e.op === 'create' && fields(e.fields))
    return { ...base, edit: { op: e.op, fields: e.fields } };
  if (owner(e) && e.op === 'delete')
    return { ...base, edit: { op: e.op, id: e.id, revision: e.revision } };
  if (owner(e) && e.op === 'update' && fields(e.fields))
    return { ...base, edit: { op: e.op, id: e.id, revision: e.revision, fields: e.fields } };
  throw new TypeError('Invalid environment edit');
}
