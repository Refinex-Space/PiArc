// A scoped desktop decision lives outside the model's transcript. Only Core supplies the
// target and revision. The decision channel independently displays the native confirmation.
import { useEffect, useRef, useState } from 'react';

import { useT } from '../app/app-context.js';
import { gitCall } from '../changes/git/protocol.js';
import type { SessionTranscript } from '../store/transcript.js';
import { revealBidi } from '../transcript/reveal.js';

const states = [
  'pending',
  'reconsidered',
  'declined',
  'succeeded',
  'changed',
  'expired',
  'blocked',
  'unknown',
  'dispatching',
  'unavailable',
] as const;
type Status = (typeof states)[number];
interface Plan {
  id: string;
  fingerprint: string;
  directory: string;
  purpose: string;
  program: string;
  version: string;
  platform: string;
  status: Status;
  ready: boolean;
  expiresAt: number;
}

function planOf(value: unknown): Plan | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  const status = states.find((state) => state === row.status);
  if (
    row.action !== 'gitInit' ||
    !status ||
    typeof row.id !== 'string' ||
    typeof row.fingerprint !== 'string' ||
    typeof row.directory !== 'string' ||
    typeof row.purpose !== 'string' ||
    typeof row.program !== 'string' ||
    typeof row.version !== 'string' ||
    typeof row.platform !== 'string' ||
    typeof row.expiresAt !== 'number' ||
    typeof row.ready !== 'boolean'
  )
    return undefined;
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    directory: row.directory,
    purpose: row.purpose,
    program: row.program,
    version: row.version,
    platform: row.platform,
    status,
    ready: row.ready,
    expiresAt: row.expiresAt,
  };
}

export function PreparationCard({
  sessionId,
  running,
  transcript,
}: {
  readonly sessionId: string;
  readonly running: boolean;
  readonly transcript?: SessionTranscript;
}) {
  const t = useT();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const inFlight = useRef(false);
  const card = useRef<HTMLElement>(null);
  const generation = useRef(0);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      if (inFlight.current) return;
      const revision = ++generation.current;
      const result = await gitCall(sessionId, { op: 'preparation' }, planOf);
      if (!active || revision !== generation.current || !result.ok) return;
      const current = result.value;
      setPlan(current);
      if (current?.status === 'pending' && !running) {
        // Another session may still be working in this directory. Watch only a displayed plan.
        const delay = current.ready ? Math.max(100, current.expiresAt - Date.now() + 20) : 1200;
        timer = setTimeout(() => {
          void read();
        }, delay);
      }
    }
    void read();
    const stop = transcript?.subscribeChanges((ids) => {
      if (
        !ids.some((id) => {
          const row = transcript.row(id);
          return (
            row?.kind === 'item' &&
            row.item.status === 'completed' &&
            row.item.type === 'dynamicToolCall' &&
            row.item.tool === 'PrepareWorkspace'
          );
        })
      )
        return;
      clearTimeout(timer);
      void read();
    });
    return () => {
      stop?.();
      active = false;
      clearTimeout(timer);
    };
  }, [sessionId, running, refresh, transcript]);
  if (!plan) return null;
  const pending = plan.status === 'pending';
  async function decide(decision: 'approve' | 'decline' | 'reconsider') {
    if (!plan || (decision === 'approve' && (!plan.ready || running)) || inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setFailed(false);
    generation.current++;
    try {
      const reply = await gitCall(
        sessionId,
        { op: 'decidePreparation', id: plan.id, fingerprint: plan.fingerprint, decision },
        planOf,
      );
      generation.current++;
      if (reply.ok) {
        setPlan(reply.value);
        card.current?.focus();
      } else {
        if (reply.failure.kind !== 'cancelled') setFailed(true);
        setRefresh((n) => n + 1);
      }
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }
  return (
    <section
      className="row approval-card preparation-card"
      ref={card}
      tabIndex={-1}
      aria-label={t('preparation.title')}
      data-testid="preparation-card"
      data-status={plan.status}
    >
      <div className="approval-box">
        <div className="approval-body">
          <header className="approval-title">
            <strong>{t('preparation.title')}</strong>
          </header>
          <div className="approval-details">
            <div className="approval-path">
              <code>{revealBidi(plan.directory)}</code>
            </div>
            {pending && (
              <>
                <p>{revealBidi(plan.purpose)}</p>
                <p>{t('preparation.effect')}</p>
                <p>{t('preparation.verify')}</p>
                <code>
                  {revealBidi(plan.program)} · {revealBidi(plan.version)} ·{' '}
                  {revealBidi(plan.platform)}
                </code>
              </>
            )}
            {(!pending || !plan.ready || running) && (
              <p role="status">
                {t(
                  pending && (!plan.ready || running)
                    ? 'preparation.busy'
                    : `preparation.${plan.status}`,
                )}
              </p>
            )}
            {failed && <p role="alert">{t('preparation.error')}</p>}
          </div>
        </div>
        {['declined', 'expired', 'changed', 'blocked'].includes(plan.status) && (
          <div className="approval-actions">
            <button
              type="button"
              className="button"
              disabled={sending}
              onClick={() => {
                void decide('reconsider');
              }}
            >
              {t('preparation.reconsider')}
            </button>
          </div>
        )}
        {pending && (
          <div className="approval-actions">
            <button
              type="button"
              className="button"
              disabled={sending}
              onClick={() => {
                void decide('decline');
              }}
            >
              {t('preparation.decline')}
            </button>
            <button
              type="button"
              className="button button-primary"
              disabled={sending || running || !plan.ready}
              onClick={() => {
                void decide('approve');
              }}
            >
              {t('preparation.approve')}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
