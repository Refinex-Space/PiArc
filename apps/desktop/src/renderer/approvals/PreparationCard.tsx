// A scoped desktop decision lives outside the model's transcript. Only Core supplies the
// target and revision. The decision channel independently displays the native confirmation.
import { useEffect, useRef, useState } from 'react';

import type { Translator } from '../../shared/i18n/index.js';
import {
  archiveSummary,
  preparationOf,
  preparationTitle,
  type NodePlan,
  type Preparation,
} from '../../shared/preparation.js';
import { useT } from '../app/app-context.js';
import { gitCall } from '../changes/git/protocol.js';
import type { SessionTranscript } from '../store/transcript.js';
import { revealBidi } from '../transcript/reveal.js';

const readPlan = (value: unknown) => preparationOf(value, URL);

function NodeDetails({ plan }: { readonly plan: NodePlan }) {
  const t = useT();
  const distribution = plan.distribution;
  return (
    <>
      <p>{t('preparation.node.scope')}</p>
      <p>
        {archiveSummary(plan, t)} · {t(`preparation.node.route.${distribution.route}`)}
      </p>
      <div className="preparation-destination">
        <span>{t('preparation.node.destination')}</span>
        <code>{revealBidi(distribution.destination)}</code>
      </div>
      <details className="preparation-distribution">
        <summary>{t('preparation.node.distribution')}</summary>
        <dl>
          <dt>{t('preparation.node.source')}</dt>
          <dd>{revealBidi(distribution.source)}</dd>
          <dt>{t('preparation.node.digest')}</dt>
          <dd>
            <code>{distribution.sha256}</code>
          </dd>
        </dl>
        <p>{t('preparation.node.verify')}</p>
        <p>{t('preparation.node.cleanup')}</p>
      </details>
    </>
  );
}

function resultText(plan: Preparation, t: Translator['t']): string {
  if (
    plan.action === 'gitInit' ||
    plan.status === 'expired' ||
    plan.status === 'reconsidered' ||
    plan.status === 'pending'
  )
    return t(`preparation.${plan.status}`);
  if (plan.status === 'succeeded')
    return t('preparation.node.succeeded', { version: plan.version });
  if (plan.status === 'unknown' && plan.observedInstalled !== undefined) {
    return t(plan.observedInstalled ? 'preparation.node.observed' : 'preparation.node.unverified');
  }
  if (plan.status === 'failed' && plan.failureStage)
    return t(`preparation.node.stage.${plan.failureStage}`);
  return t(`preparation.node.${plan.status}`);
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
  const [plan, setPlan] = useState<Preparation | null>(null);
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
      const result = await gitCall(sessionId, { op: 'preparation' }, readPlan);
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
  const node = plan.action === 'installNode';
  const title = preparationTitle(plan, t);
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
        readPlan,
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
      aria-label={title}
      data-testid="preparation-card"
      data-status={plan.status}
      data-action={plan.action}
    >
      <div className="approval-box">
        <div className="approval-body">
          <header className="approval-title">
            <strong>{title}</strong>
          </header>
          <div className="approval-details">
            <div className="approval-path">
              <code>{revealBidi(plan.directory)}</code>
            </div>
            {pending && (
              <>
                <p>{revealBidi(plan.purpose)}</p>
                {node ? (
                  <NodeDetails plan={plan} />
                ) : (
                  <>
                    <p>{t('preparation.effect')}</p>
                    <p>{t('preparation.verify')}</p>
                    <code>
                      {revealBidi(plan.program)} · {revealBidi(plan.version)} ·{' '}
                      {revealBidi(plan.platform)}
                    </code>
                  </>
                )}
              </>
            )}
            {(!pending || !plan.ready || running) && (
              <p role="status">
                {pending && (!plan.ready || running) ? t('preparation.busy') : resultText(plan, t)}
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
              {t(node ? 'preparation.node.reconsider' : 'preparation.reconsider')}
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
              {t(node ? 'preparation.node.decline' : 'preparation.decline')}
            </button>
            <button
              type="button"
              className="button button-primary"
              disabled={sending || running || !plan.ready}
              onClick={() => {
                void decide('approve');
              }}
            >
              {t(node ? 'preparation.node.review' : 'preparation.approve')}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
