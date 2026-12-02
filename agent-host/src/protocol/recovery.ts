// Recovery metadata comes only from a typed Core response, after checking each field.
import type { RecoveryDecision } from '@piarc/protocol';
import { AhpError } from './errors.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function member<T extends string>(value: unknown, choices: readonly T[]): value is T {
  return choices.some((choice) => choice === value);
}

export function recoveryDecision(value: unknown): RecoveryDecision | undefined {
  if (!isRecord(value)) return undefined;
  const {
    delivery,
    reason,
    action,
    attempts,
    waitedMs,
    inputId,
    lastCode,
    attemptId,
    taskId,
    status,
    exitCode,
  } = value;
  if (
    !member(delivery, ['notDispatched', 'unknown', 'dispatched', 'resultKnown'] as const) ||
    !member(reason, [
      'notSent',
      'recovered',
      'noProgress',
      'userDenied',
      'cancelled',
      'receiptLost',
      'recordedAttempt',
      'testFailed',
      'programUnavailable',
      'programLookupRequired',
      'pendingApprovalExpired',
    ] as const) ||
    !member(action, [
      'retryDelivery',
      'useResult',
      'queryTask',
      'verifyWithUser',
      'changeInput',
      'stop',
    ] as const)
  )
    return undefined;
  const decision: RecoveryDecision = { delivery, reason, action };
  if (
    typeof attempts === 'number' &&
    Number.isInteger(attempts) &&
    attempts >= 0 &&
    attempts <= 255
  )
    decision.attempts = attempts;
  if (typeof waitedMs === 'number' && Number.isSafeInteger(waitedMs) && waitedMs >= 0)
    decision.waitedMs = waitedMs;
  if (typeof exitCode === 'number' && Number.isSafeInteger(exitCode)) decision.exitCode = exitCode;
  if (typeof inputId === 'string' && /^[a-f0-9]{64}$/u.test(inputId)) decision.inputId = inputId;
  if (typeof lastCode === 'string' && /^[A-Z0-9_]{1,32}$/u.test(lastCode))
    decision.lastCode = lastCode;
  if (typeof attemptId === 'string' && /^[\w-]{1,64}$/u.test(attemptId))
    decision.attemptId = attemptId;
  if (typeof taskId === 'string' && /^[\w-]{1,64}$/u.test(taskId)) decision.taskId = taskId;
  if (
    member(status, [
      'notRun',
      'running',
      'succeeded',
      'failed',
      'interrupted',
      'unknown',
      'waitingForUser',
    ] as const)
  )
    decision.status = status;
  return decision;
}

/** A short observation for model transports which omit tool result details. */
export function recoveryText(decision: RecoveryDecision): string {
  return `PiArc recovery ${JSON.stringify(decision)}`;
}

export function recoveryFromError(error: unknown): RecoveryDecision | undefined {
  return error instanceof AhpError && isRecord(error.details)
    ? recoveryDecision(error.details.recovery)
    : undefined;
}
