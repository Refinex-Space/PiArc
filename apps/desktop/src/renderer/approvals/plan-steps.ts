// Only edit an unambiguous, flat execution list. All surrounding Markdown stays byte-for-byte.
import type { ApprovalRequest } from '@piarc/protocol';
import { parser } from '@lezer/markdown';
import type { SyntaxNode } from '@lezer/common';

export interface PlanSteps {
  title: string | undefined;
  from: number;
  to: number;
  ordered: boolean;
  steps: string[];
  labels: string[];
}

const stepHeading =
  /^(?:(?:execution|implementation|action) steps|steps|实施步骤|执行步骤|操作步骤|步骤)$/iu;

export function planSteps(source: string): PlanSteps | undefined {
  const root = parser.parse(source).topNode;
  const blocks: SyntaxNode[] = [];
  for (let node = root.firstChild; node; node = node.nextSibling) blocks.push(node);
  const heading = (node: SyntaxNode) =>
    source
      .slice(node.from, node.to)
      .replace(/^#{1,6}\s+|\s+#+$/gu, '')
      .trim();
  const title = blocks[0]?.name === 'ATXHeading1' ? heading(blocks[0]) : undefined;
  const named = blocks.filter(
    (b) => b.name.startsWith('ATXHeading') && stepHeading.test(heading(b)),
  );
  let list: SyntaxNode | null | undefined;
  if (named.length === 1) {
    list = named[0]?.nextSibling;
    if (list?.nextSibling && !list.nextSibling.name.startsWith('ATXHeading')) return undefined;
  } else if (!named.length) {
    if (
      /^(?:risks?|goals?|context|alternatives?|examples?|verification|validation|checks?|风险|目标|背景|备选方案|示例|验证)$/iu.test(
        title ?? '',
      )
    )
      return undefined;
    const body = title ? blocks.slice(1) : blocks;
    if (body.length !== 1 || body[0]?.name !== 'OrderedList') return undefined;
    list = body[0];
  }
  if (!list || !['OrderedList', 'BulletList'].includes(list.name)) return undefined;
  const steps: string[] = [];
  const labels: string[] = [];
  for (let item = list.firstChild; item; item = item.nextSibling) {
    const body = item.firstChild?.nextSibling;
    if (item.name !== 'ListItem' || body?.name !== 'Paragraph' || body.nextSibling)
      return undefined;
    const markup: SyntaxNode[] = [];
    body.toTree().iterate({
      enter(ref) {
        if (
          ['EmphasisMark', 'CodeMark', 'LinkMark', 'LinkTitle'].includes(ref.name) ||
          (ref.name === 'URL' && ref.node.parent?.name === 'Link')
        )
          markup.push(ref.node);
      },
    });
    let label = source.slice(body.from, body.to);
    for (const token of markup.reverse())
      label = label.slice(0, token.from) + label.slice(token.to);
    labels.push(label.trim());
    steps.push(
      source
        .slice(body.from, body.to)
        .replace(/\r?\n[ \t]+/gu, '\n')
        .trimEnd(),
    );
  }
  return steps.length
    ? {
        title,
        from: list.from,
        to: source[list.to - 1] === '\r' ? list.to - 1 : list.to,
        ordered: list.name === 'OrderedList',
        labels,
        steps,
      }
    : undefined;
}

export function replaceSteps(source: string, section: PlanSteps, steps: readonly string[]): string {
  const lineEnd = source.includes('\r\n') ? '\r\n' : '\n';
  const list = steps
    .map((text, index) => {
      const prefix = section.ordered ? String(index + 1) + '. ' : '- ';
      return (
        prefix +
        text
          .trim()
          .split(/\r?\n/u)
          .join(lineEnd + ' '.repeat(prefix.length))
      );
    })
    .join(lineEnd);
  return source.slice(0, section.from) + list + source.slice(section.to);
}

export interface StepDraft {
  readonly id: string;
  readonly text: string;
}
/** A window's draft survives virtualization; release it with its exact approval object. */
export const stepDrafts = new WeakMap<ApprovalRequest, readonly StepDraft[]>();

export function draftPlan(
  source: string,
  section: PlanSteps,
  steps: readonly StepDraft[],
): string | null | undefined {
  const texts = steps.map((step) => step.text.trim());
  if (texts.length === section.steps.length && texts.every((text, i) => text === section.steps[i]))
    return undefined;
  if (!texts.length || texts.some((text) => !text) || new Set(texts).size !== texts.length)
    return null;
  return replaceSteps(source, section, texts);
}
