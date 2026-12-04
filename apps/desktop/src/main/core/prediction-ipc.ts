// A speculative result belongs only to the live WebContents that requested it.
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { IPC_CHANNELS, isSessionId } from '../../shared/ipc.js';
import type { RegisterHandler } from '../ipc/register.js';
import type { CoreRuntime } from './native/piarc-core.js';

export function registerPrediction(
  register: RegisterHandler,
  core: Pick<CoreRuntime, 'promptPrediction'>,
) {
  const pending = new WeakMap<
    WebContents,
    { session: string; turn: string; client: string; host: string }
  >();
  register(IPC_CHANNELS.promptPrediction, async ({ sender }, [session, turn, client, cancel]) => {
    if (
      !isSessionId(session) ||
      !isSessionId(turn) ||
      !isSessionId(client) ||
      typeof cancel !== 'boolean'
    )
      throw new TypeError('Invalid prediction identity');
    const old = pending.get(sender);
    if (cancel) {
      if (old?.session === session && old.turn === turn && old.client === client) {
        pending.delete(sender);
        await core.promptPrediction(session, turn, old.host, true);
      }
      return 'null';
    }
    if (old || sender.isDestroyed() || !sender.isFocused()) return 'null';
    const record = { session, turn, client, host: randomUUID() };
    pending.set(sender, record);
    const release = () => {
      if (pending.get(sender) !== record) return;
      pending.delete(sender);
      void core.promptPrediction(session, turn, record.host, true).catch(() => undefined);
    };
    sender.once('destroyed', release);
    sender.once('render-process-gone', release);
    sender.on('did-navigate', release);
    try {
      const raw = await core.promptPrediction(session, turn, record.host, false);
      return pending.get(sender) === record && !sender.isDestroyed() && sender.isFocused()
        ? raw
        : 'null';
    } finally {
      if (pending.get(sender) === record) pending.delete(sender);
      if (!sender.isDestroyed()) {
        sender.off('destroyed', release);
        sender.off('render-process-gone', release);
        sender.off('did-navigate', release);
      }
    }
  });
}
