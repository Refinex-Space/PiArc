// Only the host knows which text accompanied tools and which response ended normally.
// Live messages and persisted entries have different IDs, but use the same classification.
import type { CompletedWork } from '@piarc/protocol';

import { isObject } from './items.js';

export const WORK_ENTRY = 'piarc.completedWork';

/** Only the versioned Responses text signature carries a presentation phase (Pi 1.5.2). */
function phaseOf(api: unknown, signature: unknown): string | undefined {
  if (
    typeof api !== 'string' ||
    !api.includes('responses') ||
    typeof signature !== 'string' ||
    !signature.startsWith('{')
  )
    return undefined;
  try {
    const value: unknown = JSON.parse(signature);
    return isObject(value) &&
      value.v === 1 &&
      typeof value.id === 'string' &&
      typeof value.phase === 'string'
      ? value.phase
      : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined; // Non-versioned signatures are opaque.
    throw error;
  }
}

export class TurnText {
  private progress: string[] = [];
  private answers: string[] = [];

  message(id: string, message: unknown): void {
    this.answers = [];
    if (!isObject(message) || !Array.isArray(message.content)) return;
    const parts: unknown[] = message.content;
    const toolStep =
      message.stopReason === 'toolUse' &&
      parts.some((part) => isObject(part) && part.type === 'toolCall');
    if (!toolStep && message.stopReason !== 'stop') return;
    for (const [index, part] of parts.entries()) {
      if (
        !isObject(part) ||
        part.type !== 'text' ||
        typeof part.text !== 'string' ||
        !part.text.trim()
      )
        continue;
      const phase = phaseOf(message.api, part.textSignature);
      const itemId = id + '#' + String(index);
      if (phase === 'commentary' || (phase === undefined && toolStep)) this.progress.push(itemId);
      else if (!toolStep && (phase === undefined || phase === 'final_answer'))
        this.answers.push(itemId);
    }
  }

  complete(durationMs?: number): CompletedWork | undefined {
    if (!this.progress.length || !this.answers.length) return undefined;
    return {
      progress: this.progress,
      answers: this.answers,
      ...(durationMs === undefined ? {} : { durationMs }),
    };
  }
}
