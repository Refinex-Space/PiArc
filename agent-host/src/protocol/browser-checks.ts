// Validate native browser observations both at the AHP boundary and when rebuilding history.
import type { BrowserCheck } from '@piarc/protocol';

export function browserChecks(value: unknown): BrowserCheck[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const result: BrowserCheck[] = [];
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object') return undefined;
    const c: Record<string, unknown> = { ...item };
    if (
      (c.sampledAt !== undefined &&
        (typeof c.sampledAt !== 'number' ||
          !Number.isSafeInteger(c.sampledAt) ||
          c.sampledAt < 0)) ||
      typeof c.selector !== 'string' ||
      c.selector.length > 512 ||
      typeof c.expected !== 'string' ||
      c.expected.length > 2048 ||
      typeof c.actual !== 'string' ||
      c.actual.length > 2049 ||
      typeof c.origin !== 'string' ||
      c.origin.length > 256 ||
      typeof c.passed !== 'boolean' ||
      typeof c.width !== 'number' ||
      !Number.isSafeInteger(c.width) ||
      c.width < 0 ||
      typeof c.consoleErrors !== 'number' ||
      !Number.isSafeInteger(c.consoleErrors) ||
      c.consoleErrors < 0
    )
      return undefined;
    const failedRequests: string[] = [];
    if (c.failedRequests !== undefined) {
      if (!Array.isArray(c.failedRequests) || c.failedRequests.length > 8) return undefined;
      for (const request of c.failedRequests as unknown[]) {
        if (typeof request !== 'string' || request.length > 384) return undefined;
        failedRequests.push(request);
      }
    }
    result.push({
      ...(typeof c.sampledAt === 'number' ? { sampledAt: c.sampledAt } : {}),
      selector: c.selector,
      expected: c.expected,
      actual: c.actual,
      origin: c.origin,
      width: c.width,
      consoleErrors: c.consoleErrors,
      passed: c.passed,
      ...(failedRequests.length ? { failedRequests } : {}),
    });
  }
  return result;
}
