// Display fields from Core's authenticated transcript window. History text and tool
// output have no authority to create or update these observations.
import type {
  Applicability,
  CaseOutcome,
  NodeTestCounts,
  VerificationKind,
  VerificationStatus,
} from '@piarc/protocol';

const KINDS: readonly VerificationKind[] = ['command', 'browser', 'preparation'];
const STATUSES: readonly VerificationStatus[] = [
  'notRun',
  'running',
  'succeeded',
  'failed',
  'interrupted',
  'unknown',
  'waitingForUser',
];
const SCOPES: readonly Applicability[] = [
  'inputsMatch',
  'changedDuringRun',
  'stale',
  'scopeUnknown',
  'observationOnly',
  'notApplicable',
];
const OUTCOMES: readonly CaseOutcome[] = ['passed', 'failed', 'noCases', 'interrupted', 'unknown'];

export interface Verification {
  readonly attemptId: string;
  readonly toolCallId: string;
  readonly turnId: string | undefined;
  readonly kind: VerificationKind;
  readonly status: VerificationStatus;
  readonly applicability: Applicability;
  readonly startedAt: number;
  readonly endedAt: number | undefined;
  readonly platform: string;
  readonly cwd: string | undefined;
  readonly inputPaths: readonly string[];
  readonly taskId: string | undefined;
  readonly exitCode: number | undefined;
  readonly signal: number | undefined;
  readonly tests: NodeTestCounts | undefined;
  readonly testStatus: CaseOutcome | undefined;
  readonly checks: readonly {
    readonly index: number;
    readonly passed: boolean;
    readonly width: number;
    readonly sampledAt: number | undefined;
  }[];
  readonly waitingForUser: boolean;
}

export interface VerificationOwner {
  readonly root: string;
  readonly session: string;
}

export interface VerificationPage {
  readonly start: number;
  readonly limit: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const string = (value: unknown) => (typeof value === 'string' ? value : undefined);
const integer = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
const natural = (value: unknown) => {
  const count = integer(value);
  return count !== undefined && count >= 0 ? count : undefined;
};

function testsOf(value: unknown): NodeTestCounts | undefined {
  if (!isRecord(value) || value.runner !== 'nodeTest' || typeof value.version !== 'string') return;
  const passed = natural(value.passed);
  const failed = natural(value.failed);
  const skipped = natural(value.skipped);
  const cancelled = natural(value.cancelled);
  if (
    passed === undefined ||
    failed === undefined ||
    skipped === undefined ||
    cancelled === undefined
  )
    return;
  return { runner: value.runner, version: value.version, passed, failed, skipped, cancelled };
}

function checkOf(value: unknown) {
  if (!isRecord(value) || typeof value.passed !== 'boolean') return [];
  const index = natural(value.index);
  const width = natural(value.width);
  if (index === undefined || width === undefined) return [];
  return [{ index, width, passed: value.passed, sampledAt: natural(value.sampledAt) }];
}

export function verificationOf(value: unknown, owner: VerificationOwner): Verification | undefined {
  if (!isRecord(value) || value.rootSessionId !== owner.root || value.sessionId !== owner.session)
    return;
  const kind = KINDS.find((k) => k === value.kind);
  const status = STATUSES.find((s) => s === value.status);
  const applicability = SCOPES.find((s) => s === value.applicability);
  const startedAt = natural(value.startedAt);
  if (
    !kind ||
    !status ||
    !applicability ||
    startedAt === undefined ||
    typeof value.attemptId !== 'string' ||
    typeof value.toolCallId !== 'string' ||
    typeof value.platform !== 'string'
  )
    return;
  return {
    attemptId: value.attemptId,
    toolCallId: value.toolCallId,
    turnId: string(value.turnId),
    kind,
    status,
    applicability,
    startedAt,
    endedAt: natural(value.endedAt),
    platform: value.platform,
    cwd: string(value.cwd),
    inputPaths: Array.isArray(value.inputPaths)
      ? value.inputPaths.filter((v): v is string => typeof v === 'string')
      : [],
    taskId: string(value.taskId),
    exitCode: integer(value.exitCode),
    signal: integer(value.signal),
    tests: testsOf(value.tests),
    testStatus: OUTCOMES.find((s) => s === value.testStatus),
    checks: Array.isArray(value.checks) ? value.checks.flatMap(checkOf) : [],
    waitingForUser: value.waitingForUser === true,
  };
}

export function verificationKind(item: Record<string, unknown>): VerificationKind | undefined {
  switch (item.type) {
    case 'commandExecution':
      return 'command';
    case 'browser':
      return 'browser';
    case 'dynamicToolCall':
      if (item.tool === 'PrepareWorkspace') return 'preparation';
  }
  return undefined;
}
