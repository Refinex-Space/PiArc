// Review a ledger-bound plan, request a revised document or approve the current version.
import type { ApprovalRequest } from '@piarc/protocol';
import { useEffect, useRef, useState, useMemo } from 'react';

import { useApp } from '../app/app-context.js';
import { IconButton } from '../app/IconButton.js';
import { Keycaps } from '../app/Keycaps.js';
import { reason } from '../shell/errors.js';
import { BlockedGlyph, CloseIcon, CommentIcon } from '../shell/icons.js';
import { showPanel } from '../shell/registry.js';
import { approvalLabel } from './approval-label.js';
import { answerRequest } from './answer.js';
import { ApprovalOrigin } from './ApprovalOrigin.js';
import { planComments, usePlanComments } from './plan-comments.js';
import { commentsOf } from './plan-reply.js';
import { useApprovalKeys } from './use-approval-keys.js';

import { planSteps, draftPlan, stepDrafts, type StepDraft } from './plan-steps.js';
import { PlanStepsEditor } from './PlanStepsEditor.js';

type Choice = 'revision' | 'acceptEdits' | 'default' | 'comments' | 'stop';

/** Puts the caret in the composer of the conversation `from` is in. */
function focusComposer(from: HTMLElement | null): void {
  const input = from
    ?.closest('.conversation')
    ?.querySelector<HTMLElement>('.composer [contenteditable="true"]');
  input?.focus();
}

export function PlanApprovalCard({ request }: { readonly request: ApprovalRequest }) {
  const { t, keyPlatform } = useApp();
  const card = useRef<HTMLElement>(null);
  const comments = usePlanComments(request.requestId);
  const source = request.plan ?? '';
  const section = useMemo(() => planSteps(source), [source]);
  const [allSteps, setAllSteps] = useState(false);
  const [draft, setDraft] = useState(() => stepDrafts.get(request));
  const editing = draft !== undefined;
  const revision = section && draft ? draftPlan(source, section, draft) : undefined;
  function changeDraft(next: readonly StepDraft[] | undefined) {
    if (next) stepDrafts.set(request, next);
    else stepDrafts.delete(request);
    setDraft(next);
  }
  const busy = useRef(false);
  const [waiting, setWaiting] = useState<Choice | undefined>(undefined);
  const [error, setError] = useState('');
  // The plan is read in the panel: bring it forward when a plan arrives.
  useEffect(() => {
    showPanel('plan');
  }, [request.requestId]);

  function settle(work: () => Promise<unknown>, choice: Choice) {
    if (busy.current) return;
    busy.current = true;
    setWaiting(choice);
    setError('');
    work()
      .then((outcome) => {
        if (outcome === 'applied' && (choice === 'comments' || choice === 'revision')) {
          planComments.clear(request.requestId);
          stepDrafts.delete(request);
        }
        if (outcome === 'handled') setError(t('approval.handled'));
        if (outcome === 'cancelled' || choice === 'stop') {
          busy.current = false;
          setWaiting(undefined);
        }
      })
      .catch((e: unknown) => {
        setError(reason(e));
        busy.current = false;
        setWaiting(undefined);
      });
  }

  function answer(choice: 'acceptEdits' | 'default' | 'comments') {
    if (editing) return;
    settle(
      () =>
        answerRequest(
          request,
          choice === 'comments'
            ? { decision: 'deny', comments: commentsOf(request) }
            : { decision: 'allowOnce', mode: choice },
        ),
      choice,
    );
  }

  const revise = () => {
    focusComposer(card.current);
  };
  useApprovalKeys(
    card,
    (key) => {
      if (editing) {
        if (key === 'deny' && card.current?.contains(document.activeElement))
          changeDraft(undefined);
        return;
      }
      if (key === 'allowOnce') answer('acceptEdits');
      else if (key === 'allowSession') answer('default');
      else revise();
    },
    undefined,
    true,
  );

  return (
    <section
      ref={card}
      className="row approval-card plan-card"
      tabIndex={-1}
      aria-label={approvalLabel(request, t)}
      data-testid="approval-card"
      data-approval-card="plan"
      data-request-id={request.requestId}
    >
      <div className="approval-box is-plan" aria-busy={waiting !== undefined}>
        <header className="approval-title">
          <strong>{section?.title ?? t('approval.kind.plan')}</strong>
          <span className="approval-title-end">
            <button
              type="button"
              className="approval-link"
              data-testid="plan-open-panel"
              onClick={() => {
                showPanel('plan');
              }}
            >
              {t('plan.openPanel')}
            </button>
          </span>
        </header>
        <ApprovalOrigin request={request} />
        {section ? (
          editing ? (
            <PlanStepsEditor steps={draft} change={changeDraft} disabled={waiting !== undefined} />
          ) : (
            <>
              {' '}
              <ol className="plan-steps">
                {(allSteps ? section.labels : section.labels.slice(0, 7)).map((text, index) => (
                  <li key={index}>
                    <span className="plan-step-mark">
                      <BlockedGlyph />
                    </span>
                    <span>{text}</span>
                  </li>
                ))}
              </ol>
              {section.labels.length > 7 && (
                <button
                  type="button"
                  className="plan-edit-link"
                  aria-expanded={allSteps}
                  onClick={() => {
                    setAllSteps(!allSteps);
                  }}
                >
                  {allSteps
                    ? t('plan.collapse')
                    : t('plan.step.more', { count: section.labels.length - 7 })}
                </button>
              )}
            </>
          )
        ) : (
          <p className="approval-message plan-card-hint">{t('plan.card.hint')}</p>
        )}
        {editing && revision === null && (
          <p className="plan-validation">{t('plan.step.invalid')}</p>
        )}
        {comments.length > 0 && (
          <ul
            className="plan-card-comments"
            data-testid="plan-comments"
            aria-label={t('plan.comments', { count: comments.length })}
          >
            {comments.map((c) => (
              <li key={c.id} data-testid="plan-comment">
                <button
                  type="button"
                  className="plan-card-comment"
                  onClick={() => {
                    showPanel('plan');
                    planComments.open(request.requestId, c.id);
                  }}
                >
                  <span className="plan-card-quote">
                    <CommentIcon />
                    <span className="truncate">{c.quote}</span>
                  </span>
                  <span className="plan-card-text">{c.text}</span>
                </button>
                <IconButton
                  size="xs"
                  label={t('plan.comment.delete')}
                  className="plan-card-remove"
                  onClick={() => {
                    planComments.remove(request.requestId, c.id);
                  }}
                >
                  <CloseIcon />
                </IconButton>
              </li>
            ))}
          </ul>
        )}
        <div className="approval-actions plan-actions">
          {section && !editing && (
            <button
              className="plan-edit-link"
              type="button"
              data-testid="plan-edit-steps"
              disabled={waiting !== undefined}
              onClick={() => {
                changeDraft(section.steps.map((text, id) => ({ id: String(id), text })));
              }}
            >
              {t('plan.step.edit')}
            </button>
          )}
          {editing && section ? (
            <div className="approval-main">
              <button
                type="button"
                className="button button-ghost"
                disabled={waiting !== undefined}
                onClick={() => {
                  changeDraft(undefined);
                }}
              >
                {t('plan.step.discard')}
              </button>
              <button
                type="button"
                className="button button-primary"
                data-testid="plan-revise-steps"
                disabled={!revision || waiting !== undefined}
                onClick={() => {
                  if (!revision) return;
                  settle(
                    () =>
                      answerRequest(request, {
                        decision: 'deny',
                        feedback: t('plan.step.feedback', {
                          plan: revision,
                        }),
                        comments: commentsOf(request),
                      }),
                    'revision',
                  );
                }}
              >
                {t(waiting === 'revision' ? 'plan.step.sending' : 'plan.step.submit')}
              </button>
            </div>
          ) : (
            <div className="approval-main">
              <button
                type="button"
                className="button button-ghost"
                disabled={waiting !== undefined}
                data-testid="plan-stop"
                data-tooltip={t('plan.stopHint')}
                onClick={() => {
                  settle(() => window.piarc.abort(request.sessionId), 'stop');
                }}
              >
                {t('plan.stop')}
              </button>
              {comments.length > 0 ? (
                <button
                  type="button"
                  className="button"
                  disabled={waiting !== undefined}
                  data-testid="plan-send-comments"
                  onClick={() => {
                    answer('comments');
                  }}
                >
                  {t('plan.sendComments', { count: comments.length })}
                </button>
              ) : null}
              <button
                type="button"
                className="button button-ghost"
                disabled={waiting !== undefined}
                data-testid="plan-approve-auto"
                aria-keyshortcuts={keyPlatform === 'mac' ? 'Meta+Enter' : 'Control+Enter'}
                onClick={() => {
                  answer('acceptEdits');
                }}
              >
                {t('plan.approveAuto')}
                <span className="approval-keys" aria-hidden="true">
                  <Keycaps binding="Mod+Enter" platform={keyPlatform} />
                </span>
              </button>
              <button
                type="button"
                className="button button-primary"
                disabled={waiting !== undefined}
                data-testid="plan-approve-manual"
                data-tooltip={t('plan.approveManualHint')}
                data-tooltip-keys="Mod+Shift+Enter"
                aria-keyshortcuts={
                  keyPlatform === 'mac' ? 'Meta+Shift+Enter' : 'Control+Shift+Enter'
                }
                onClick={() => {
                  answer('default');
                }}
              >
                {t('plan.approveManual')}
              </button>
            </div>
          )}
        </div>
        {error && (
          <p className="approval-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}
