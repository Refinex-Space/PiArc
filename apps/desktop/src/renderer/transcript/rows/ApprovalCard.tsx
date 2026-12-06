// An approval in the transcript (ADR-0078): a hairline card of at most 480 px with the request
// as one sentence, its details, the editable rules and the decisions, the primary "Allow once"
// last with its keys. Actions refer to the revision and host connection shown. Only a newer
// Core snapshot can remove the row. In particular, cancelling the native confirmation leaves
// it actionable.
import { approvalLabel } from '../../approvals/approval-label.js';
import { sendAnswer } from '../../approvals/answer.js';
import type { ApprovalRequest } from '@piarc/protocol';
import { useRef, useState } from 'react';
import type { ApprovalAnswer } from '../../../shared/ipc.js';
import { useApp } from '../../app/app-context.js';
import { revealBidi } from '../reveal.js';
import { reason } from '../../shell/errors.js';
import { useApprovalKeys } from '../../approvals/use-approval-keys.js';
import { canAlwaysAllow } from './approval-keys.js';
import { DiffView } from './tools.js';
import { CommandText, DiffPill } from './parts.js';
import { ApprovalOrigin } from '../../approvals/ApprovalOrigin.js';
import { Button } from '../../app/Button.js';
import { Keycaps } from '../../app/Keycaps.js';
import { baseName } from './summary.js';

const PREVIEW_CHARS = 480;
const PREVIEW_LINES = 8;

export function ApprovalCard({ request }: { readonly request: ApprovalRequest }) {
  const { t, keyPlatform } = useApp();
  const card = useRef<HTMLElement>(null);
  const [feedback, setFeedback] = useState('');
  // Feedback is written on request ("Add feedback"); the field takes focus when it opens.
  const [writing, setWriting] = useState(false);
  const feedbackFocused = useRef(false);
  const offered = request.rules ?? [];
  const [rules, setRules] = useState(offered.join('\n'));
  const edited = rules
    .split('\n')
    .map((r) => r.trim())
    .filter(Boolean);
  const [directory, setDirectory] = useState(request.directory ?? '');
  const [expanded, setExpanded] = useState(false);
  const busy = useRef(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  const content = [request.command, request.diff?.unified].filter(Boolean).join('\n');
  const long = content.length > PREVIEW_CHARS || content.split('\n').length > PREVIEW_LINES;
  // T39: a network-domain card names a host; its "always" adds it to the allowed domains.
  const network = request.tool === 'SandboxNetwork' && request.domain != null;
  // ADR-0089: a site card names the address the agent's page asks for; "once" covers this call,
  // "always" saves the card's own `Browser(domain:…)` rule (Core saves exactly that rule).
  const site = request.tool === 'BrowserSite' ? request.site : undefined;
  // B2.6.6: a page of the agent's browser uploads a file, or the agent saves a download.
  const browserFile =
    request.tool === 'BrowserUpload' || request.tool === 'BrowserSave' ? request.tool : undefined;
  // ADR-0092: the agent's script starts a launch configuration; the card names it.
  const ownCard =
    network || site != null || browserFile !== undefined || request.tool === 'BrowserServer';
  const computer = request.tool === 'ComputerControl';
  const allowPersistent =
    !network && request.protectedPath !== true && (offered.length > 0 || request.directory != null);
  function answer(decision: ApprovalAnswer['decision']) {
    if (busy.current) return;
    busy.current = true;
    setWaiting(true);
    setError('');
    const { sessionId, requestId, revision, connectionEpoch } = request;
    sendAnswer(request.tool, {
      sessionId,
      requestId,
      revision,
      connectionEpoch,
      decision,
      ...(decision === 'deny' && feedback ? { feedback } : {}),
      ...(decision === 'allowAlways' && offered.length > 0 ? { rules: edited } : {}),
      ...(decision === 'allowAlways' && request.directory != null ? { directory } : {}),
      ...(decision === 'allowAlways' && network && request.domain != null
        ? { domain: request.domain }
        : {}),
    })
      .then(async (raw) => {
        const value: unknown = JSON.parse(raw);
        const status =
          value && typeof value === 'object' && 'status' in value ? value.status : undefined;
        if (status === 'cancelled') {
          busy.current = false;
          setWaiting(false);
        } else if (status === 'stale' || status === 'alreadyHandled') {
          setError(t('approval.handled'));
          await window.piarc.resendSnapshots();
        } else if (status !== 'applied') throw new Error('Invalid approval response');
      })
      .catch((e: unknown) => {
        setError(reason(e));
        busy.current = false;
        setWaiting(false);
      });
  }
  // T46: while the Auto mode reviewer decides, the card takes no answer.
  const reviewing = request.review?.state === 'reviewing';
  useApprovalKeys(
    card,
    (key) => {
      answer(key);
    },
    (key) => reviewing || (key === 'allowSession' && request.protectedPath === true),
  );
  const gated = allowPersistent && !canAlwaysAllow(false, long, expanded);
  const title = network
    ? t('approval.network')
    : site != null
      ? t('approval.site')
      : browserFile === 'BrowserUpload'
        ? t('approval.browserUpload')
        : browserFile === 'BrowserSave'
          ? t('approval.browserSave')
          : request.tool === 'BrowserServer'
            ? t('approval.browserServer')
            : computer
              ? t('computer.confirmAction')
              : request.kind === 'command'
                ? t('approval.title.command')
                : (request.tool === 'LSP' || request.tool === 'AstEdit') &&
                    request.files !== undefined &&
                    request.files.length > 1
                  ? t('approval.title.lsp', { count: request.files.length })
                  : request.kind === 'fileChange' && request.path
                    ? t('approval.title.edit', { name: revealBidi(baseName(request.path)) })
                    : t(`approval.kind.${request.kind}`);
  return (
    <section
      ref={card}
      className="row approval-card"
      tabIndex={-1}
      aria-label={approvalLabel(request, t)}
      data-testid="approval-card"
      data-approval-card={request.kind}
      data-request-id={request.requestId}
    >
      <div className="approval-box">
        <div className="approval-body">
          <header className="approval-title">
            <strong>{title}</strong>
            {!ownCard && <span className="approval-tool">{request.tool}</span>}
          </header>
          <ApprovalOrigin request={request} />
          <ReviewLine request={request} />
          <div className="approval-details">
            {request.sandbox != null && !network && (
              <div
                className={`approval-sandbox${request.sandbox === 'unsandboxed' ? ' is-outside' : ''}`}
                data-testid="approval-sandbox"
                data-place={request.sandbox}
              >
                {t(
                  request.sandbox === 'unsandboxed'
                    ? 'approval.outsideSandbox'
                    : 'approval.inSandbox',
                )}
              </div>
            )}
            {network && request.domain != null && (
              <div className="approval-path" data-testid="approval-domain">
                {t('approval.networkHost', { target: request.domain })}
              </div>
            )}
            {site != null && (
              <>
                <div className="approval-path" data-testid="approval-site">
                  {t('approval.siteUrl', { url: revealBidi(site.url) })}
                </div>
                {site.hosts != null && site.hosts.length > 0 && (
                  <div className="approval-path" data-testid="approval-site-hosts">
                    {t('approval.siteHosts', { hosts: revealBidi(site.hosts.join(', ')) })}
                  </div>
                )}
              </>
            )}
            {request.cwd && (
              <div className="approval-path">
                {/* A desktop card names its target app here, not a directory. */}
                {computer
                  ? revealBidi(request.cwd)
                  : t('approval.cwd', { path: revealBidi(request.cwd) })}
              </div>
            )}
            {request.path && <div className="approval-path">{revealBidi(request.path)}</div>}
            {/* The editable field below names the directory when "always" can keep it. */}
            {request.directory && (reviewing || !allowPersistent) && (
              <div className="approval-path">
                {t('approval.directory')} · {revealBidi(request.directory)}
              </div>
            )}
            {long && !expanded ? (
              <pre className="bash-command approval-value is-clipped">
                <CommandText
                  text={revealBidi(
                    content.split('\n').slice(0, PREVIEW_LINES).join('\n').slice(0, PREVIEW_CHARS),
                  )}
                />
                …
              </pre>
            ) : (
              <>
                {request.command && (
                  <pre className="bash-command approval-value">
                    <CommandText text={revealBidi(request.command)} />
                  </pre>
                )}
                {request.files !== undefined && request.files.length > 1 ? (
                  <div className="approval-files" data-testid="approval-files">
                    {request.files.map((file) => (
                      <div key={file.path} className="approval-file">
                        <div className="approval-file-head">
                          <span className="approval-file-path">{revealBidi(file.path)}</span>
                          <DiffPill added={file.added} removed={file.removed} />
                        </div>
                        {file.hunks.length ? (
                          <DiffView
                            hunks={file.hunks}
                            limit={expanded ? Infinity : 12}
                            onShowAll={() => {
                              setExpanded(true);
                            }}
                          />
                        ) : (
                          <pre className="bash-command approval-value">
                            {revealBidi(file.unified) || t('transcript.file.noDiff')}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                ) : null}
                {(request.files === undefined || request.files.length <= 1) &&
                  request.diff &&
                  (request.diff.hunks.length ? (
                    <DiffView
                      hunks={request.diff.hunks}
                      limit={Infinity}
                      onShowAll={() => {
                        setExpanded(true);
                      }}
                    />
                  ) : (
                    <pre className="bash-command approval-value">
                      {revealBidi(request.diff.unified) || t('transcript.file.noDiff')}
                    </pre>
                  ))}
              </>
            )}
            {long && !expanded && (
              <button
                type="button"
                className="approval-link"
                onClick={() => {
                  setExpanded(true);
                }}
              >
                {t('approval.expand')}
              </button>
            )}
          </div>
          {!reviewing && allowPersistent && offered.length > 0 && (
            <label className="approval-field">
              <span className="approval-field-label">{t('approval.rule')}</span>
              <textarea
                value={rules}
                rows={Math.min(Math.max(rules.split('\n').length, 1), 6)}
                data-testid="approval-rules"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                readOnly={
                  request.kind === 'permissionExpansion' &&
                  (request.tool === 'MemoryImport' || site != null)
                }
                onChange={(e) => {
                  setRules(e.target.value);
                }}
              />
            </label>
          )}
          {!reviewing && allowPersistent && request.directory != null && (
            <label className="approval-field">
              <span className="approval-field-label">{t('approval.directory')}</span>
              <input
                value={directory}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(e) => {
                  setDirectory(e.target.value);
                }}
              />
            </label>
          )}
          {!reviewing && !ownCard && !writing && (
            <button
              type="button"
              className="approval-link approval-add-feedback"
              data-testid="approval-add-feedback"
              onClick={() => {
                setWriting(true);
              }}
            >
              {t('approval.addFeedback')}
            </button>
          )}
          {!reviewing && !ownCard && writing && (
            <label className="approval-field">
              <span className="visually-hidden">{t('approval.feedback')}</span>
              <textarea
                className="approval-feedback"
                value={feedback}
                rows={2}
                placeholder={t('approval.feedback')}
                ref={(element) => {
                  if (element !== null && !feedbackFocused.current) {
                    feedbackFocused.current = true;
                    element.focus();
                  }
                }}
                onChange={(e) => {
                  setFeedback(e.target.value);
                }}
              />
            </label>
          )}
        </div>
        {!reviewing && (
          <div className="approval-decide">
            {gated && <p className="approval-gate">{t('approval.readGate')}</p>}
            <div className="approval-actions">
              {(allowPersistent || network) && (
                <span className="approval-persist">
                  {allowPersistent && (
                    <Button
                      disabled={
                        waiting ||
                        gated ||
                        (offered.length > 0 && edited.length === 0) ||
                        (request.directory != null && !directory.trim())
                      }
                      onClick={() => {
                        answer('allowAlways');
                      }}
                    >
                      {t('approval.always')}
                    </Button>
                  )}
                  {network && (
                    <Button
                      disabled={waiting}
                      data-testid="approval-add-domain"
                      onClick={() => {
                        answer('allowAlways');
                      }}
                    >
                      {t('approval.addToAllowlist')}
                    </Button>
                  )}
                </span>
              )}
              <span className="approval-main">
                <Button
                  disabled={waiting}
                  aria-keyshortcuts="Escape"
                  onClick={() => {
                    answer('deny');
                  }}
                >
                  {feedback.trim() === '' ? t('approval.deny') : t('approval.denyFeedback')}
                </Button>
                {request.protectedPath !== true && (
                  <Button
                    disabled={waiting}
                    aria-keyshortcuts={keyNames('Shift+Mod+Enter', keyPlatform)}
                    onClick={() => {
                      answer('allowSession');
                    }}
                  >
                    {t('approval.session')}
                  </Button>
                )}
                <Button
                  variant="primary"
                  disabled={waiting}
                  aria-keyshortcuts={keyNames('Mod+Enter', keyPlatform)}
                  onClick={() => {
                    answer('allowOnce');
                  }}
                >
                  {site != null ? t('approval.siteOnce') : t('approval.once')}
                  <span className="approval-keys" aria-hidden="true">
                    <Keycaps binding="Mod+Enter" platform={keyPlatform} />
                  </span>
                </Button>
              </span>
            </div>
          </div>
        )}
        {error && (
          <p className="approval-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}

/** A binding's keys as `aria-keyshortcuts` names them. */
function keyNames(binding: string, platform: 'mac' | 'other'): string {
  return binding.replace(/\bMod\b/u, platform === 'mac' ? 'Meta' : 'Control');
}

/** T46: the Auto mode reviewer is deciding the card, or why the card came back to the user. */
function ReviewLine({ request }: { readonly request: ApprovalRequest }) {
  const { t } = useApp();
  const review = request.review;
  if (review == null) return null;
  if (review.state === 'reviewing') {
    return (
      <p className="approval-review is-reviewing" data-testid="approval-reviewing" role="status">
        {review.model == null
          ? t('approval.review.reviewing')
          : t('approval.review.reviewingWith', { model: review.model })}
      </p>
    );
  }
  const why = review.fallback ?? 'unsure';
  return (
    <p className="approval-review" data-testid="approval-review" data-fallback={why}>
      {t(`approval.review.fallback.${why}`)}
      {review.reason != null && review.reason !== '' && (
        <>
          {' '}
          <span className="approval-review-reason">{revealBidi(review.reason)}</span>
        </>
      )}
    </p>
  );
}
