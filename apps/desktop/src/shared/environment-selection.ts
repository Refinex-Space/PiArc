import { ENVIRONMENT_KINDS, type EnvironmentKind, type EnvironmentOwner } from './environments.js';
import { record, uuid, revision } from './environment-resources.js';
export interface EnvironmentChoice {
  readonly owner: EnvironmentOwner;
  readonly fingerprint: string;
  readonly revision: number;
  readonly environment: string | null;
}
interface Option {
  readonly id: string;
  readonly kind: EnvironmentKind;
  readonly name: string;
}
export interface ResourceReference {
  readonly id: string;
  readonly alias: string;
  readonly resourceType: string;
  readonly environment: string;
}
export interface EnvironmentChoices {
  readonly resources?: ResourceReference[];
  readonly choices: Option[];
  readonly owner?: EnvironmentOwner;
  readonly fingerprint?: string;
  readonly revision?: number;
  readonly selected?: string | null;
}
export function environmentChoice(v: unknown): EnvironmentChoice {
  if (
    !record(v) ||
    !record(v.owner) ||
    !uuid(v.owner.id) ||
    !revision(v.owner.revision) ||
    typeof v.fingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(v.fingerprint) ||
    typeof v.revision !== 'number' ||
    !Number.isSafeInteger(v.revision) ||
    v.revision < 0 ||
    !(v.environment === null || uuid(v.environment))
  )
    throw new TypeError('Invalid environment choice');
  return {
    owner: { id: v.owner.id, revision: v.owner.revision },
    fingerprint: v.fingerprint,
    revision: v.revision,
    environment: v.environment,
  };
}
export function choicesOf(text: string): EnvironmentChoices {
  const v: unknown = JSON.parse(text);
  if (!record(v) || !Array.isArray(v.choices)) throw new TypeError('Invalid environment choices');
  if (!v.choices.length && !v.owner) return { choices: [] };
  const c = environmentChoice({ ...v, environment: v.selected });
  const resources: ResourceReference[] = Array.isArray(v.resources)
    ? v.resources.map((r: unknown) => {
        if (
          !record(r) ||
          !uuid(r.id) ||
          !uuid(r.environment) ||
          typeof r.alias !== 'string' ||
          typeof r.resourceType !== 'string'
        )
          throw new TypeError('Invalid resource reference');
        return {
          id: r.id,
          environment: r.environment,
          alias: r.alias,
          resourceType: r.resourceType,
        };
      })
    : [];
  return {
    ...c,
    resources,
    selected: c.environment,
    choices: v.choices.map((r: unknown) => {
      if (!record(r) || !uuid(r.id) || typeof r.name !== 'string')
        throw new TypeError('Invalid environment choice');
      const kind = ENVIRONMENT_KINDS.find((k) => k === r.kind);
      if (!kind) throw new TypeError('Invalid environment kind');
      return { id: r.id, name: r.name, kind };
    }),
  };
}
