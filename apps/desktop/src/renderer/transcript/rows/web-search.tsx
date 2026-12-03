// A WebSearch call (T38): the query, the backend that answered and the sources. A source opens
// only through the main process's confirmation (`window.piarc.openExternal`, architecture
// section 8.5), never in the app window.
import { useContext, useId, useState } from 'react';
import { ReferenceFace, referenceIcons } from '../markdown/ReferenceFace.js';
import { referenceKind, type ReferenceKind } from '../markdown/reference.js';
import { ReplyMedia, ReplyMediaReady } from '../markdown/ReplyMedia.js';
import { revealBidi } from '../reveal.js';
import type { Item, WebSearchSource } from '@piarc/protocol';

import { useT } from '../../app/app-context.js';
import { safeHref } from '../markdown/text.js';
import { TranscriptContext, useExpanded } from '../services.js';
import { StepRow, type StepState } from './parts.js';
import { ReviewNote } from './review.js';

type WebSearchItem = Extract<Item, { type: 'webSearch' }>;

function open(url: string): void {
  window.piarc.openExternal(url).catch((error: unknown) => {
    console.error('[transcript] opening a search result failed', error);
  });
}

function Results({
  sources,
  complete,
}: {
  sources: readonly WebSearchSource[];
  complete: boolean;
}) {
  const t = useT(),
    session = useContext(TranscriptContext)?.fileLinks?.sessionId,
    id = useId();
  const [chosen, setChosen] = useState<ReferenceKind>('web');
  const entries = sources.map((source) => {
    const href = safeHref(source.url),
      url = href ? new URL(href) : undefined;
    return { source, href, url, kind: referenceKind(url?.pathname ?? '') };
  });
  const kinds = (['web', 'image', 'document', 'audio', 'video'] as const).filter((k) =>
    entries.some((e) => e.kind === k),
  );
  const current = kinds.includes(chosen) ? chosen : kinds[0];
  return (
    <div className="web-search-results">
      {kinds.length > 1 && (
        <div className="search-kinds" aria-label={t('transcript.webSearch.sources')} role="tablist">
          {kinds.map((kind, i) => {
            const Icon = referenceIcons[kind];
            return (
              <button
                type="button"
                role="tab"
                aria-selected={kind === current}
                tabIndex={kind === current ? 0 : -1}
                id={id + kind}
                aria-controls={id + 'results'}
                key={kind}
                onClick={() => {
                  setChosen(kind);
                }}
                onKeyDown={(e) => {
                  const next =
                    e.key === 'Home'
                      ? 0
                      : e.key === 'End'
                        ? kinds.length - 1
                        : e.key === 'ArrowRight'
                          ? (i + 1) % kinds.length
                          : e.key === 'ArrowLeft'
                            ? (i + kinds.length - 1) % kinds.length
                            : -1;
                  const target = kinds[next];
                  if (!target) return;
                  e.preventDefault();
                  setChosen(target);
                  e.currentTarget.ownerDocument.getElementById(id + target)?.focus();
                }}
              >
                <Icon size={16} />
                {t(('reply.reference.' + kind) as `reply.reference.${ReferenceKind}`)}
              </button>
            );
          })}
        </div>
      )}
      <div
        role={kinds.length > 1 ? 'tabpanel' : undefined}
        aria-labelledby={kinds.length > 1 ? id + String(current) : undefined}
        id={id + 'results'}
      >
        <ol
          className="web-search-sources"
          data-kind={current}
          aria-label={t('transcript.webSearch.sources')}
        >
          {entries
            .filter((e) => e.kind === current)
            .map(({ source, href, url, kind }, i) => {
              const face = (
                <ReferenceFace
                  kind={kind}
                  title={revealBidi(source.title)}
                  source={url?.host ?? ''}
                  excerpt={source.snippet}
                />
              );
              return (
                <li
                  key={String(i) + source.url}
                  className="web-search-source"
                  data-testid="web-search-source"
                >
                  {href &&
                  url?.protocol === 'https:' &&
                  session &&
                  (kind === 'audio' || kind === 'video' || kind === 'image') ? (
                    <ReplyMediaReady.Provider value={complete}>
                      <ReplyMedia
                        source={href}
                        label={revealBidi(source.title || url.host)}
                        kind={kind}
                        onOpen={() => {
                          open(href);
                        }}
                      />
                    </ReplyMediaReady.Provider>
                  ) : href ? (
                    <a
                      className="search-result-link"
                      href={href}
                      title={revealBidi(href)}
                      onClick={(e) => {
                        e.preventDefault();
                        open(href);
                      }}
                    >
                      {face}
                    </a>
                  ) : (
                    <span>{face}</span>
                  )}
                </li>
              );
            })}
        </ol>
      </div>
    </div>
  );
}

export function WebSearchCard({ id, item }: { readonly id: string; readonly item: WebSearchItem }) {
  const t = useT();
  const sources = item.sources ?? [];
  const backend = item.backend ?? undefined;
  const [open, setOpen] = useExpanded(id, true);
  const state: StepState =
    item.status === 'inProgress' ? 'busy' : item.status === 'failed' ? 'failed' : 'done';
  const hasBody = sources.length > 0 || item.status === 'completed' || item.review != null;
  return (
    <div
      className={`row row-web-search is-${item.status}`}
      data-testid="web-search-card"
      data-row-id={id}
      data-status={item.status}
    >
      <StepRow
        verb={t('transcript.webSearch.verb')}
        meta={
          <span className="web-search-query" data-testid="web-search-query">
            {item.query}
          </span>
        }
        metaTitle={item.query}
        state={state}
        outcome={item.status === 'failed' ? t('transcript.tool.status.failed') : undefined}
        trail={
          backend === undefined ? undefined : (
            <span className="web-search-backend">
              {backend === 'native'
                ? t('transcript.webSearch.native')
                : t('transcript.webSearch.service', { name: backend })}
            </span>
          )
        }
        expanded={hasBody ? open : undefined}
        onToggle={() => {
          setOpen(!open);
        }}
      >
        <ReviewNote review={item.review} />
        {sources.length > 0 ? (
          <Results sources={sources} complete={item.status === 'completed'} />
        ) : item.status === 'completed' ? (
          <div className="step-note web-search-empty">{t('transcript.webSearch.none')}</div>
        ) : null}
      </StepRow>
    </div>
  );
}
