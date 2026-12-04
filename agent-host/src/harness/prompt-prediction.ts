// Build a bounded record from user-authored inputs and a normally completed response.
// Opaque or oversized goals cause abstention because truncation could drop a prohibition.
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { INPUT_ENTRY } from '../runtime/input.js';
import { isObject } from '../runtime/items.js';
import { PREDICTION_SYSTEM, PREDICTION_EXAMPLES } from './prompts/prompt-prediction.js';

export const PREDICTION_LIMITS = Object.freeze({
  inputTokens: 4096,
  outputTokens: 80,
  deadlineMs: 4000,
  ttlMs: 30_000,
  concurrency: 2,
  userMessages: 5,
  entries: 256,
  graphemes: 100,
});

const sensitive =
  /-----BEGIN [\w ]*PRIVATE KEY|(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|AKIA|ASIA)[\w-]{10,}|\bBearer\s+[\w.+/=-]+|(?:password|secret|token|api[_ -]?key|密码|密钥)\s*[=:：]\s*\S|[\w+.-]{1,64}@[\w.-]{1,253}\.[a-z]{2,}/iu;
const unsafeSource =
  /<browser-context\b|\x60\x60\x60|<terminal[-_ ]|[\u202a-\u202e\u2066-\u2069]/iu;
const terminal =
  /(?:到此为止|本次.{0,5}结束|不用继续|先到这里|先这样|暂时不需要|stop here|no further (?:work|action)|that's all|ここまで|終了して)/iu;
const consequential =
  /(?:\b(?:commit|push|publish|deploy|delete|approve|authorize|purchase|upload|grant|sudo|token|password|credentials?|secrets?|publish|merge|overwrite|email|install(?:ation|ing|ed)?)\b|提交代码|推送|部署|发布|删除|批准|授权|上传|同意|密码|密钥|覆盖|合并|外发|安装|凭据|コミット|プッシュ|削除|承認|公開|デプロイ)/iu;
const restricted =
  /(?:\bonly\b|\b(?:never|don't|do not|must not|without)\b|只(?:做|分析|读)|不要|不得|禁止|别|暂不|しないで|のみ)/iu;
const pending =
  /(?:尚未|未(?:跑|执行|验证|测试|启动|构建|实现)|还(?:没|差|需)|待(?:确认|运行|测试|验证|实现)|下一步|仍需|not (?:yet|run|tested|built|verified|started|implemented)|haven.t|hasn.t|remain|pending|still need|未実施|未確認|まだ|未検証|未実装)/iu;
const choices =
  /(?:三个方案|多个方案|请选择|二选一|which (?:option|approach)|choose (?:one|between)|どちら|選んで)/iu;
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export interface PredictionContext {
  readonly originalGoal: string;
  readonly recentUsers: readonly string[];
  readonly latestResult: string;
  readonly actions: readonly string[];
}

/** Byte-level upper estimate for byte-fallback tokenizers, including JSON framing. */
export function withinPredictionBudget(
  prompt: string,
  budget = PREDICTION_LIMITS.inputTokens,
): boolean {
  return (
    Buffer.byteLength(prompt) +
      Buffer.byteLength(PREDICTION_SYSTEM) +
      Math.max(...Object.values(PREDICTION_EXAMPLES).map((v) => Buffer.byteLength(v))) +
      64 <=
    budget
  );
}

export function predictionContext(branch: readonly SessionEntry[]): PredictionContext | undefined {
  if (!branch.length || branch.length > PREDICTION_LIMITS.entries) return undefined;
  const users: string[] = [];
  const actions: string[] = [];
  const tools = new Set<string>();
  let original: string | undefined;
  let latestResult = '';
  let typed: string | undefined;
  let hasInput = false;
  for (const entry of branch) {
    if (entry.type === 'compaction' || entry.type === 'branch_summary') return undefined;
    if (entry.type === 'custom' && entry.customType === INPUT_ENTRY) {
      const data: unknown = entry.data;
      if (
        !isObject(data) ||
        data.action ||
        data.referenceContext ||
        data.command ||
        (Array.isArray(data.attachments) && data.attachments.length) ||
        (Array.isArray(data.mentions) && data.mentions.length)
      )
        return undefined;
      hasInput = true;
      typed = typeof data.text === 'string' ? data.text : undefined;
    }
    if (entry.type !== 'message') continue;
    const m = entry.message;
    if ('content' in m && Array.isArray(m.content) && m.content.length > 256) return undefined;
    if (m.role === 'user') {
      if (!hasInput) return undefined;
      const text =
        typed ??
        (typeof m.content === 'string'
          ? m.content
          : m.content.length === 1 && m.content[0]?.type === 'text'
            ? m.content[0].text
            : undefined);
      hasInput = false;
      typed = undefined;
      if (
        !text ||
        text.length > 1600 ||
        !text.trim() ||
        sensitive.test(text) ||
        unsafeSource.test(text) ||
        Buffer.byteLength(text) > 1600
      )
        return undefined;
      original ??= text;
      users.push(text);
      if (users.length > PREDICTION_LIMITS.userMessages) {
        const old = users.shift();
        if (old && old !== original && restricted.test(old)) return undefined;
      }
      latestResult = '';
      actions.length = 0;
    } else if (m.role === 'assistant') {
      for (const part of m.content) if (part.type === 'toolCall') tools.add(part.id);
      latestResult = '';
      if (m.stopReason === 'stop') {
        for (const part of m.content) {
          if (part.type !== 'text') continue;
          if (part.text.length + latestResult.length > 12_000) return undefined;
          latestResult += (latestResult ? '\n' : '') + part.text;
        }
      }
    } else if (m.role === 'toolResult') {
      if (!tools.delete(m.toolCallId)) return undefined;
      if (/browser|computer|environment|credential|secret/i.test(m.toolName)) return undefined;
      if (!/^[A-Za-z]{1,32}$/u.test(m.toolName)) continue;
      actions.push(m.toolName + (m.isError ? ' failed' : ' completed'));
      if (actions.length > 8) actions.shift();
    }
  }
  if (
    tools.size > 0 ||
    !original ||
    !latestResult.trim() ||
    sensitive.test(latestResult) ||
    unsafeSource.test(latestResult) ||
    terminal.test(users.at(-1) ?? '') ||
    choices.test(latestResult)
  )
    return undefined;
  const selected = [...users];
  // Retire obsolete user messages first. Losing an instruction would change intent.
  while (
    selected.length > 1 &&
    !withinPredictionBudget(
      JSON.stringify({ originalGoal: original, recentUsers: selected, latestResult, actions }),
    )
  ) {
    const retired = selected[0];
    if (retired && retired !== original && restricted.test(retired)) break;
    selected.shift();
  }
  const make = (result: string) =>
    Object.freeze({
      originalGoal: original,
      recentUsers: Object.freeze([...selected]),
      latestResult: result,
      actions: Object.freeze(actions),
    });
  const full = make(latestResult);
  if (withinPredictionBudget(JSON.stringify(full))) return full;
  // Retain whole result paragraphs, including any stated constraints. Never split a tool exchange.
  const paragraphs = latestResult.split(/\n\s*\n/u);
  const relevant = paragraphs.filter(
    (v, i) => pending.test(v) || restricted.test(v) || i === paragraphs.length - 1,
  );
  const compact = make(relevant.join('\n\n'));
  return withinPredictionBudget(JSON.stringify(compact)) ? compact : undefined;
}

// Check the subject of the requested action against the unresolved clause. These terms
// classify evidence; the UI never generates a sentence from a category.
const subjects = [
  /integration|集成|結合/iu,
  /unit test|单测|单元|単体/iu,
  /build|compile|maven|gradle|构建|编译|ビルド/iu,
  /typecheck|type check|类型检查|型チェック/iu,
  /clippy|lint|审计|audit/iu,
  /benchmark|latency|performance|memory|rss|p95|耗时|性能|延迟|計測|数値|指标/iu,
  /focus|keyboard|screen.reader|焦点|键盘|读屏/iu,
  /ui|theme|zoom|window|layout|启动应用|界面|窗口|缩放|主题|ダーク/iu,
  /implement|implementation|实现|実装/iu,
  /compare|comparison|对比|比较|比較/iu,
  /fixture|样本|夹具/iu,
  /reconnect|restart|恢复|重启/iu,
  /test|verification|verify|check|测试|验证|核对|确认|確認/iu,
  /document|table|summary|specification|文档|表格|总结|综述|图/iu,
];
const modifications =
  /implement|rewrite|patch|change (?:the|this)|fix (?:the|this)|modify|edit |重写|修复|修改|改动|实现|実装|変更し/iu;
const readOnly =
  /read.only|analy[sz]e.{0,28}only|only analy[sz]e|do not (?:change|edit|modify)|without (?:changing|editing)|只(?:做)?分析|只读|不要(?:动|改|修)|不(?:改|修改)(?:动|代码|文件)|変更しない/iu;
function grounded(text: string, c: PredictionContext): boolean {
  const goals = [c.originalGoal, ...c.recentUsers].join(' ');
  const evidence = goals + ' ' + c.latestResult;
  if (/文件|ファイル|\bfiles?\b/iu.test(text) && !/文件|ファイル|\bfiles?\b/iu.test(evidence))
    return false;
  if (
    /^(?:run|execute) (?:the |a )?.*(?:table|diagram|summary|checklist|document)\b/iu.test(text) &&
    !/\b(?:test|check|verification|validator|generator)\b/iu.test(text)
  )
    return false;
  if (readOnly.test(goals) && modifications.test(text)) return false;
  const clauses = c.latestResult.split(/[。！？;；\n]|(?<=\.)\s+|，|, (?=but|while)/u);
  const outstanding = clauses.filter((v) => pending.test(v)).join(' ');
  if (!outstanding) return false;
  const specialized = subjects.slice(0, 2);
  if (specialized.some((pattern) => pattern.test(text) && !pattern.test(outstanding))) return false;
  const topic = subjects.some(
    (pattern) => pattern.test(text) && pattern.test(outstanding) && pattern.test(goals),
  );
  // Exact identifiers and local terminology also ground narrowly scoped continuations.
  const words = [...text.matchAll(/[a-zA-Z][\w-]{3,}|[\p{Script=Han}]{2,}/gu)].map((m) =>
    m[0].toLowerCase(),
  );
  const shared = words.some(
    (word) =>
      word.length >= 3 &&
      goals.toLowerCase().includes(word) &&
      outstanding.toLowerCase().includes(word),
  );
  return topic || shared;
}

/** A retry, a final answer or an assistant's generic offer is insufficient evidence for another paid request. */
export function hasPredictionOpportunity(c: PredictionContext): boolean {
  const latest = c.recentUsers.at(-1) ?? c.originalGoal;
  return !terminal.test(latest) && !choices.test(c.latestResult) && pending.test(c.latestResult);
}

export function predictionCandidate(raw: string, context: PredictionContext): string | undefined {
  if (raw.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return undefined;
  const text = raw.trim();
  if (
    !text ||
    /(?:\s(?:or|alternatively)\s|或者|または)|(?:https?:\/\/)|(?:^|\s)(?:~\/|\/[^\s]+\/|[A-Za-z]:\\)/iu.test(
      text,
    ) ||
    /NO[_ ]PREDICTION|^[\s"'“‘「『\x60#>*{[\]/!-]|^\d+[.)]|^(?:prediction|suggestion|next message|预测|建议|候选)\s*[:：]|^(?:I(?:'ll| will)|让我|我来帮|以下是)/iu.test(
      text,
    ) ||
    sensitive.test(text) ||
    consequential.test(text) ||
    unsafeSource.test(text) ||
    [...segmenter.segment(text)].length > PREDICTION_LIMITS.graphemes
  )
    return undefined;
  if (
    /^(?:the (?:user|developer) |next user|用户(?:想|需要|接下来|会说)|次のユーザー|ユーザー(?:は|の発言))|^run (?:the |a )?(?:[\w-]+ )?(?:summary|explanation|documentation)[.!]?$/iu.test(
      text,
    )
  )
    return undefined;
  const normalize = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/[.!?。？！]+$/u, '');
  const normalized = normalize(text);
  if (normalize(context.latestResult) === normalized) return undefined;
  if (
    /(?:\band\b|\bthen\b|，|然后|再(?:跑|测|做)|してから)/iu.test(text) &&
    [context.originalGoal, ...context.recentUsers].some((v) => normalize(v) === normalized)
  )
    return undefined;
  const resultClauses = context.latestResult.split(/[。！？;；\n]|(?<=\.)\s+|，/u);
  if (resultClauses.some((v) => normalize(v) === normalized)) return undefined;
  if (
    !/[?？]$/u.test(text) &&
    /\b(?:is|are|was|were|has|have) (?:not|still|pending|complete)|(?:已经|已完成|尚未执行|还没运行)|未実施です/iu.test(
      text,
    )
  )
    return undefined;
  const goal = context.recentUsers.at(-1) ?? context.originalGoal;
  if (/\p{Script=Han}/u.test(goal) && !/\p{Script=Han}/u.test(text)) return undefined;
  if (!/[ぁ-ヿ]/u.test(goal) && /[ぁ-ヿ]/u.test(text)) return undefined;
  if (/[ぁ-ヿ]/u.test(goal) && !/[ぁ-ヿ]/u.test(text)) return undefined;
  if (!/\p{Script=Han}|[ぁ-ヿ]/u.test(goal) && /\p{Script=Han}|[ぁ-ヿ]/u.test(text))
    return undefined;
  if (terminal.test(goal) || choices.test(context.latestResult) || !grounded(text, context))
    return undefined;
  const evidence = [context.originalGoal, ...context.recentUsers, context.latestResult].join('\n');
  for (const match of text.matchAll(
    /[\w.-]+\.(?:tsx?|jsx?|rs|java|json|ya?ml|md|py)\b|\b[A-Za-z]+(?:[A-Z][a-z]+)+\b/gu,
  ))
    if (!evidence.includes(match[0])) return undefined;
  return text;
}
