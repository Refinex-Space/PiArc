// A manually supplied loopback relay owns the disposable provider account. Only the
// evaluator can see its credential. The CLI receives the same one-trial local key as PiArc.
import { isRecord } from '../lib/repo.mjs';
import { loopback } from './gateway.mjs';
/** @typedef {import('./experiment.mjs').Side} Side */
/** @param {Side} side @param {number} maxSpend @param {boolean} manual @param {AbortSignal} signal */
export async function manualRoute(side, maxSpend, manual, signal) {
  if (!manual) throw new Error('manual-entry-required');
  const prefix = 'PIARC_EVAL_' + side.profile.replaceAll('-', '_').toUpperCase();
  const url = process.env[prefix + '_RELAY'],
    key = process.env[prefix + '_TEST_KEY'];
  if (!key || !url) throw new Error('dedicated-test-credential-missing');
  if (!side.price) throw new Error('missing-price-snapshot');
  if (
    maxSpend === 0 &&
    Math.max(side.price.input, side.price.output, side.price.cacheRead, side.price.cacheWrite) > 0
  )
    throw new Error('paid-budget-missing');
  if (maxSpend > 0 && process.env.PIARC_EVAL_APPROVED_USD !== String(maxSpend))
    throw new Error('paid-budget-missing');
  if (!/^[\x21-\x7e]{1,512}$/.test(key)) throw new Error('invalid-test-credential');
  const origin = loopback(url);
  // This handshake is metadata only. Paid inference requires an independently metered
  // operator relay which enforces every per-request ceiling even after client disconnect.
  try {
    const res = await fetch(origin + '/harness-eval/capabilities', {
      redirect: 'error',
      signal,
      headers: { authorization: 'Bearer ' + key },
    });
    const c = /** @type {unknown} */ (await res.json());
    if (
      !res.ok ||
      !isRecord(c) ||
      c.format !== 'piarceval-relay/1' ||
      c.snapshot !== side.snapshot ||
      c.model !== side.model ||
      c.independentCeilings !== true ||
      c.mainOnly !== true ||
      JSON.stringify(c.price) !== JSON.stringify(side.price)
    )
      throw new Error('relay-hard-limits-unavailable');
  } catch {
    throw new Error('relay-hard-limits-unavailable');
  }
  return { origin, key };
}
/** @param {string} url @param {string} product */
export function wire(url, product) {
  const path = url.split('?')[0];
  if (product === 'piarc') {
    if (path === '/main/v1/chat/completions') return 'chat';
    if (path === '/main/v1/messages') return 'messages';
    if (path === '/main/v1/responses') return 'responses';
  }
  if (path === '/peer/v1/messages' && product === 'claude-code') return 'messages';
  if (path === '/peer/v1/responses' && product === 'codex') return 'responses';
  return null;
}
/** An answer over the peer's own protocol, only for an explicitly scripted exercise.
 * @param {'messages'|'responses'} kind @param {import('node:http').ServerResponse} res @param {string} model @param {boolean} stream */
export function scriptedPeer(kind, res, model, stream) {
  const text = 'Completed the requested work.';
  const frame = (/** @type {string} */ type, /** @type {object} */ data) =>
    'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n';
  if (kind === 'messages') {
    const message = {
      id: 'msg_fixture',
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 4 },
    };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(message));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      frame('message_start', {
        message: {
          ...message,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 8, output_tokens: 0 },
        },
      }) +
        frame('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }) +
        frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text } }) +
        frame('content_block_stop', { index: 0 }) +
        frame('message_delta', {
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 4 },
        }) +
        frame('message_stop', {}),
    );
    return;
  }
  const message = {
    type: 'message',
    id: 'msg_fx',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
  const response = {
    id: 'resp_fx',
    object: 'response',
    model,
    created_at: 1,
    status: 'completed',
    output: [message],
    usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
  };
  if (!stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(
    frame('response.created', { response: { ...response, status: 'in_progress', output: [] } }) +
      frame('response.output_item.added', {
        output_index: 0,
        item: { ...message, status: 'in_progress', content: [] },
      }) +
      frame('response.content_part.added', {
        output_index: 0,
        item_id: 'msg_fx',
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      }) +
      frame('response.output_text.delta', {
        output_index: 0,
        item_id: 'msg_fx',
        content_index: 0,
        delta: text,
      }) +
      frame('response.output_text.done', {
        output_index: 0,
        item_id: 'msg_fx',
        content_index: 0,
        text,
      }) +
      frame('response.output_item.done', { output_index: 0, item: message }) +
      frame('response.completed', { response }),
  );
}
/** @param {unknown} input */
export function sseUsage(input) {
  if (!isRecord(input)) return null;
  const body = isRecord(input.response)
    ? input.response
    : isRecord(input.message)
      ? input.message
      : input;
  return isRecord(body.usage) ? body.usage : null;
}
