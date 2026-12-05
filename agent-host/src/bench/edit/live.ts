// The live benchmark: a real model gets the task and PiArc's Read and Edit tools (descriptions,
// schemas, prompt lines and result texts of the format under test) and works until it stops
// calling tools or reaches the request cap. Success is the exact expected file. Requests,
// tool calls, refused edits and the provider's token counts are recorded per run.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createReadToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  validateToolArguments,
  type Api,
  type AssistantMessage,
  type Message,
  type Model,
  type MutableModels,
  type Tool,
  type ToolCall,
  type ToolResultMessage,
} from '@earendil-works/pi-ai';
import type { EditFormat } from '@piarc/protocol';

import { EDIT_SCHEMAS } from '../../tools/edit.js';
import { withEditFormat } from '../../tools/edit-presentations.js';
import { DEFAULT_PROFILE } from '../../tools/profile.js';
import type { EngineBridge } from './bridge.js';
import type { Task } from './corpus.js';
import { BenchWorkspace } from './workspace.js';

/** Model requests per run at most. */
export const MAX_REQUESTS = 10;

export interface LiveRun {
  readonly model: string;
  readonly format: EditFormat;
  readonly task: string;
  readonly category: string;
  readonly repeat: number;
  readonly success: boolean;
  readonly requests: number;
  readonly reads: number;
  readonly edits: number;
  readonly failedEdits: number;
  readonly rejections: Record<string, number>;
  /** Tool calls whose arguments failed the schema. */
  readonly invalidCalls: number;
  readonly tokens: { input: number; output: number; cacheRead: number; total: number };
  /** Characters of the Edit calls' arguments the model wrote. */
  readonly editChars: number;
  readonly ms: number;
  /** A provider or harness failure that ended the run (excluded from the rates). */
  readonly error?: string;
}

const SYSTEM =
  'You are a coding agent working in a repository. Make exactly the change the user asks for ' +
  'with the tools, and nothing else: no reformatting, no other improvements. Read a file before ' +
  'you edit it. When the change is made, reply with one short sentence and call no more tools.';

function systemPrompt(format: EditFormat): string {
  const profile = withEditFormat(DEFAULT_PROFILE, format);
  const lines = [profile.Read, profile.Edit].flatMap((p) => [p.snippet, ...p.guidelines]);
  return `${SYSTEM}\n\nTools:\n${lines.map((l) => `- ${l}`).join('\n')}`;
}

function tools(format: EditFormat): Tool[] {
  const profile = withEditFormat(DEFAULT_PROFILE, format);
  return [
    {
      name: 'Read',
      description: profile.Read.description,
      parameters: createReadToolDefinition('.').parameters,
    },
    { name: 'Edit', description: profile.Edit.description, parameters: EDIT_SCHEMAS[format] },
  ];
}

function toolResult(call: ToolCall, text: string, isError: boolean): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: 'text', text }],
    isError,
    timestamp: Date.now(),
  };
}

export interface LiveSetup {
  readonly models: MutableModels;
  readonly model: Model<Api>;
  readonly label: string;
  readonly bridge: EngineBridge;
}

/** One run of `task` in `format`. */
export async function runLive(
  setup: LiveSetup,
  task: Task,
  format: EditFormat,
  repeat: number,
): Promise<LiveRun> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'piarc-edit-live-'));
  const workspace = new BenchWorkspace(dir, task, format, setup.bridge);
  workspace.setup();
  const started = Date.now();
  const tokens = { input: 0, output: 0, cacheRead: 0, total: 0 };
  const messages: Message[] = [
    {
      role: 'user',
      content: `${task.prompt}\n\nThe file is ${task.file} in the working directory.`,
      timestamp: Date.now(),
    },
  ];
  const toolList = tools(format);
  let requests = 0;
  let invalidCalls = 0;
  let editChars = 0;
  let error: string | undefined;
  try {
    while (requests < MAX_REQUESTS) {
      requests += 1;
      const reply: AssistantMessage = await setup.models.complete(setup.model, {
        systemPrompt: systemPrompt(format),
        messages,
        tools: toolList,
      });
      tokens.input += reply.usage.input;
      tokens.output += reply.usage.output;
      tokens.cacheRead += reply.usage.cacheRead;
      tokens.total += reply.usage.totalTokens;
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted') {
        error = reply.errorMessage ?? reply.stopReason;
        break;
      }
      messages.push(reply);
      const calls = reply.content.filter((b): b is ToolCall => b.type === 'toolCall');
      if (calls.length === 0) break;
      for (const call of calls) {
        let args: Record<string, unknown>;
        try {
          const tool = toolList.find((t) => t.name === call.name);
          if (tool === undefined) throw new Error(`Tool ${call.name} not found`);
          const validated: unknown = validateToolArguments(tool, call);
          args =
            typeof validated === 'object' && validated !== null
              ? (validated as Record<string, unknown>)
              : {};
        } catch (failure) {
          invalidCalls += 1;
          if (call.name === 'Edit') {
            workspace.stats.edits += 1;
            workspace.stats.failedEdits += 1;
            workspace.stats.rejections.schema = (workspace.stats.rejections.schema ?? 0) + 1;
          }
          messages.push(
            toolResult(call, failure instanceof Error ? failure.message : String(failure), true),
          );
          continue;
        }
        if (call.name === 'Edit') editChars += JSON.stringify(call.arguments).length;
        const outcome =
          call.name === 'Read' ? await workspace.read(args) : await workspace.edit(args);
        messages.push(toolResult(call, outcome.text, outcome.isError));
      }
    }
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure);
  }
  const success = error === undefined && workspace.done();
  rmSync(dir, { recursive: true, force: true });
  return {
    model: setup.label,
    format,
    task: task.id,
    category: task.category,
    repeat,
    success,
    requests,
    reads: workspace.stats.reads,
    edits: workspace.stats.edits,
    failedEdits: workspace.stats.failedEdits,
    rejections: workspace.stats.rejections,
    invalidCalls,
    tokens,
    editChars,
    ms: Date.now() - started,
    ...(error === undefined ? {} : { error }),
  };
}
