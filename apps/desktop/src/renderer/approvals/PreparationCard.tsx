// A scoped desktop decision lives outside the model's transcript. Only Core supplies the
// target and revision. The decision channel independently displays the native confirmation.
import { useEffect, useRef, useState } from 'react';

import type { Translator } from '../../shared/i18n/index.js';
import {
  archiveSummary,
  gitInstallGuides,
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
const DISPATCH_CHECK_MS = 350;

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

const buttons = {
  gitInit: ['preparation.approve', 'preparation.decline', 'preparation.reconsider'],
  obtainGit: [
    'preparation.gitSetup.recheck',
    'preparation.gitSetup.decline',
    'preparation.gitSetup.reconsider',
  ],
  installNode: [
    'preparation.node.review',
    'preparation.node.decline',
    'preparation.node.reconsider',
  ],
  installWheel: [
    'preparation.wheel.review',
    'preparation.node.decline',
    'preparation.node.reconsider',
  ],
} as const;

function PlanDetails({ plan }: { readonly plan: Preparation }) {
  const t = useT();
  switch (plan.action) {
    case 'installNode':
      return <NodeDetails plan={plan} />;
    case 'gitInit':
      return (
        <>
          <p>{t('preparation.effect')}</p>
          <p>{t('preparation.verify')}</p>
          <code>
            {revealBidi(plan.program)} · {revealBidi(plan.version)} · {revealBidi(plan.platform)}
          </code>
        </>
      );
    case 'obtainGit': {
      const guide = gitInstallGuides[plan.system];
      return (
        <>
          <p>{t(`preparation.gitSetup.${plan.system}`)}</p>
          <p>{t('preparation.gitSetup.scope')}</p>
          <p>{t('preparation.gitSetup.verify')}</p>
          <a
            href={guide}
            onClick={(event) => {
              event.preventDefault();
              void window.piarc.openExternal(guide).catch((error: unknown) => {
                console.error('[preparation] opening the Git guide failed', error);
              });
            }}
          >
            {t('preparation.gitSetup.guide')}
          </a>
        </>
      );
    }
    case 'installWheel':
      return (
        <>
          <p>{t('preparation.wheel.scope')}</p>
          <p>{t('preparation.wheel.verify')}</p>
          <div className="preparation-destination">
            <span>{t('preparation.wheel.interpreter')}</span>
            <code>{revealBidi(plan.wheel.interpreter)}</code>
          </div>
          <div className="preparation-destination">
            <span>{t('preparation.wheel.destination')}</span>
            <code>{revealBidi(plan.program)}</code>
          </div>
          <details className="preparation-distribution">
            <summary>{t('preparation.wheel.details')}</summary>
            <dl>
              <dt>{t('preparation.node.source')}</dt>
              <dd>{revealBidi(plan.wheel.source)}</dd>
              <dt>{t('preparation.node.digest')}</dt>
              <dd>
                <code>{plan.wheel.sha256}</code>
              </dd>
            </dl>
          </details>
        </>
      );
  }
}

function resultText(plan: Preparation, t: Translator['t']): string {
  if (plan.action === 'obtainGit' && plan.status === 'pending' && plan.stillMissing)
    return t('preparation.gitSetup.missing');
  if (
    plan.action === 'gitInit' ||
    plan.status === 'expired' ||
    plan.status === 'reconsidered' ||
    plan.status === 'pending'
  )
    return t(`preparation.${plan.status}`);
  if (plan.action === 'obtainGit') {
    if (plan.status === 'succeeded')
      return t('preparation.gitSetup.succeeded', { version: plan.version });
    if (plan.status === 'declined') return t('preparation.gitSetup.declined');
    return t('preparation.gitSetup.stopped');
  }
  if (plan.action === 'installWheel') {
    if (
      plan.status === 'succeeded' ||
      plan.status === 'failed' ||
      plan.status === 'changed' ||
      plan.status === 'blocked' ||
      plan.status === 'declined' ||
      plan.status === 'unknown' ||
      plan.status === 'dispatching'
    )
      return t(`preparation.wheel.${plan.status}`);
    return t('preparation.wheel.failed');
  }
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
  onDecision,
}: {
  readonly sessionId: string;
  readonly running: boolean;
  readonly transcript?: SessionTranscript;
  readonly onDecision?: () => void;
}) {
  const t = useT();
  const [plan, setPlan] = useState<Preparation | null>(null);
  const [decisionInFlight, setDecisionInFlight] = useState<'approve' | 'decline' | 'reconsider'>();
  const sending = decisionInFlight !== undefined;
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
      if (
        current?.status === 'pending' &&
        !running &&
        (!current.ready || current.action !== 'obtainGit')
      ) {
        // Another session may still be working in this directory. Watch only a displayed plan.
        // A manual handoff survives its original turn. It has no timed execution grant to expire.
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
  const awaitingDispatch =
    decisionInFlight === 'approve' && plan?.status === 'pending' && plan.action !== 'obtainGit';
  const decisionPlan = plan?.id;
  useEffect(() => {
    if (!awaitingDispatch) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function readProgress() {
      const observed = await gitCall(sessionId, { op: 'preparation' }, readPlan);
      if (!active || !inFlight.current) return;
      if (
        observed.ok &&
        observed.value?.id === decisionPlan &&
        observed.value?.status === 'dispatching'
      ) {
        setPlan(observed.value);
        onDecision?.();
      } else {
        timer = setTimeout(() => void readProgress(), DISPATCH_CHECK_MS);
      }
    }
    timer = setTimeout(() => void readProgress(), DISPATCH_CHECK_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [awaitingDispatch, decisionPlan, onDecision, sessionId]);
  if (!plan) return null;
  const pending = plan.status === 'pending';
  const [approveLabel, declineLabel, reconsiderLabel] = buttons[plan.action];
  const stillMissing = plan.action === 'obtainGit' && plan.stillMissing;
  const title = preparationTitle(plan, t);
  async function decide(decision: 'approve' | 'decline' | 'reconsider') {
    if (!plan || (decision === 'approve' && (!plan.ready || running)) || inFlight.current) return;
    inFlight.current = true;
    setDecisionInFlight(decision);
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
        const current = card.current;
        const selection = current?.ownerDocument.getSelection();
        if (
          current?.contains(current.ownerDocument.activeElement) &&
          (!selection || selection.isCollapsed) &&
          reply.value?.status !== 'pending'
        )
          current.focus({ preventScroll: true });
        setPlan(reply.value);
        onDecision?.();
      } else {
        if (reply.failure.kind !== 'cancelled') setFailed(true);
        setRefresh((n) => n + 1);
      }
    } finally {
      inFlight.current = false;
      setDecisionInFlight(undefined);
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
                <PlanDetails plan={plan} />
              </>
            )}
            {!pending && (
              <details className="preparation-distribution">
                <summary>{t('preparation.originalPlan')}</summary>
                <PlanDetails plan={plan} />
              </details>
            )}
            {(!pending || !plan.ready || running || stillMissing) && (
              <p role="status">
                {pending && (!plan.ready || running) && !sending
                  ? t('preparation.busy')
                  : resultText(plan, t)}
              </p>
            )}
            {plan.action === 'obtainGit' && plan.status === 'succeeded' && (
              <code className="approval-path">{revealBidi(plan.program)}</code>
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
              {t(reconsiderLabel)}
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
              {t(declineLabel)}
            </button>
            <button
              type="button"
              className="button button-primary"
              disabled={sending || running || !plan.ready}
              onClick={() => {
                void decide('approve');
              }}
            >
              {t(approveLabel)}
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
