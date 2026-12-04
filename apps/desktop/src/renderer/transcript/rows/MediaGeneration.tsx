import { useContext, useEffect, useRef, useState } from 'react';
import { useApp } from '../../app/app-context.js';
import { TranscriptContext } from '../services.js';
import { CopyGlyph, DownloadGlyph, PencilIcon } from '../../shell/icons.js';
import { MediaTrigger } from '../../files/markdown/MediaTrigger.js';
import { ReplyPlayer } from '../markdown/ReplyPlayer.js';
import { mediaView, type MediaView } from '../../../shared/media-generation.js';
import type { MessageId } from '../../../shared/i18n/en.js';
import { reason } from '../../shell/errors.js';

const labels: Readonly<Record<string, MessageId>> = {
  restoring: 'media.restoring',
  inProgress: 'media.approval',
  submitting: 'media.submitting',
  submissionUnknown: 'media.unknown',
  queued: 'media.queued',
  generating: 'media.generating',
  downloading: 'media.downloading',
  downloadFailed: 'media.downloadFailed',
  completed: 'media.completed',
  failed: 'media.failed',
  paused: 'media.paused',
  cancelRequested: 'media.cancelling',
  cancelled: 'media.cancelled',
  interrupted: 'media.interrupted',
  declined: 'media.declined',
};
const active = new Set([
  'inProgress',
  'submitting',
  'queued',
  'generating',
  'downloading',
  'cancelRequested',
]);
function Wave() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!el || !ctx) return;
    let visible = false,
      frame = 0,
      last = 0;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)');
    const draw = (time: number) => {
      frame = 0;
      if (!visible || document.hidden) return;
      if (!last || time - last >= 32 || reduced.matches) {
        last = time;
        const w = el.clientWidth,
          h = el.clientHeight,
          dpr = Math.min(devicePixelRatio || 1, 2);
        if (w <= 0 || h <= 0) return;
        if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
          el.width = Math.round(w * dpr);
          el.height = Math.round(h * dpr);
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = getComputedStyle(el).color;
        const gap = Math.max(8, w / 24),
          angle = reduced.matches ? 0 : time / 1800;
        for (let x = gap; x <= w - gap; x += gap)
          for (let y = gap; y <= h - gap; y += gap) {
            const amplitude =
              (1 +
                Math.cos(
                  (x / w) * 5 + (y / h) * 3.8 - angle + Math.sin((y / h) * 5 + angle) * 0.9,
                )) /
              2;
            ctx.globalAlpha = 0.14 + amplitude * 0.48;
            ctx.beginPath();
            ctx.arc(x, y, 0.55 + amplitude * gap * 0.13, 0, Math.PI * 2);
            ctx.fill();
          }
      }
      if (!reduced.matches) frame = requestAnimationFrame(draw);
    };
    const refresh = () => {
      cancelAnimationFrame(frame);
      last = 0;
      draw(performance.now());
    };
    const view = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting === true;
      refresh();
    });
    view.observe(el);
    const size = new ResizeObserver(refresh);
    size.observe(el);
    document.addEventListener('visibilitychange', refresh);
    reduced.addEventListener('change', refresh);
    return () => {
      cancelAnimationFrame(frame);
      view.disconnect();
      size.disconnect();
      reduced.removeEventListener('change', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  return <canvas aria-hidden="true" ref={canvas} />;
}

export function MediaGeneration({
  tool,
  call,
  turn,
  status,
  requestedRatio,
  embedded = false,
}: {
  tool: string;
  call: string;
  turn?: string | undefined;
  status: string;
  requestedRatio?: unknown;
  embedded?: boolean;
}) {
  const view = useContext(TranscriptContext),
    sessionId = view?.fileLinks?.sessionId;
  const { t, format } = useApp();
  const [loaded, setLoaded] = useState(false);
  const [job, setJob] = useState<MediaView>(),
    [url, setUrl] = useState(''),
    [error, setError] = useState('');
  const [editing, setEditing] = useState(false),
    [edit, setEdit] = useState(''),
    [revision, refresh] = useState(0);

  useEffect(() => {
    if (!sessionId || !turn) return;
    const controller = new AbortController();
    let alive = true,
      timer = 0,
      grant = '';
    const load = async () => {
      const target = { sessionId, turn, call };
      const next = mediaView(await window.piarc.mediaAdmin({ op: 'detail', ...target }));
      if (!alive) return;
      setJob(next);
      setLoaded(true);
      if (next?.phase === 'completed' && next.artifact) {
        grant = await window.piarc.mediaAdmin({ op: 'acquire', ...target });
        if (!controller.signal.aborted) setUrl(grant);
        else await window.piarc.mediaAdmin({ op: 'release', url: grant });
      } else if (next ? active.has(next.phase) : status === 'inProgress') {
        timer = window.setTimeout(run, 1500);
      }
    };
    const run = () => {
      void load().catch((e: unknown) => {
        if (alive) setError(reason(e));
      });
    };
    setLoaded(false);
    setUrl('');
    setError('');
    run();
    return () => {
      controller.abort();
      alive = false;
      clearTimeout(timer);
      if (grant)
        void window.piarc.mediaAdmin({ op: 'release', url: grant }).catch((e: unknown) => {
          console.error('[media preview]', e);
        });
    };
  }, [sessionId, turn, call, status, revision]);
  const kind =
    job?.kind ?? (tool === 'GenerateSpeech' ? 'audio' : tool.includes('Video') ? 'video' : 'image');
  const phase =
    job?.phase ?? (status === 'completed' ? (loaded ? 'interrupted' : 'restoring') : status);
  const phaseText = t(labels[phase] ?? 'media.failed');
  const originalRatio =
    job?.artifact?.width && job.artifact.height
      ? String(job.artifact.width) + ':' + String(job.artifact.height)
      : undefined;
  const ratio = job?.ratio ?? requestedRatio ?? originalRatio;
  const pair = typeof ratio === 'string' ? ratio.split(':').map(Number) : [];
  const portrait = pair.length === 2 && Number(pair[0]) < Number(pair[1]);
  const aspect =
    typeof ratio === 'string' && /^[1-9][0-9]{0,4}:[1-9][0-9]{0,4}$/u.test(ratio)
      ? ratio.replace(':', ' / ')
      : kind === 'image'
        ? '1 / 1'
        : '16 / 9';
  const percentage =
    phase === 'downloading' && job?.total && typeof job.received === 'number'
      ? job.received / job.total
      : phase === 'generating' && typeof job?.progress === 'number'
        ? job.progress
        : undefined;
  const percent = percentage === undefined ? undefined : Math.round(percentage * 100);
  const save = () => {
    if (url)
      void window.piarc.mediaAdmin({ op: 'save', url }).catch((e: unknown) => {
        setError(reason(e));
      });
  };
  const control = (op: 'retry' | 'cancel') => {
    if (sessionId && turn)
      void window.piarc
        .mediaAdmin({ op, sessionId, turn, call })
        .then(() => {
          refresh((v) => v + 1);
        })
        .catch((e: unknown) => {
          setError(reason(e));
        });
  };
  const title = t(
    kind === 'image' ? 'media.image' : kind === 'video' ? 'media.video' : 'media.speech',
  );
  return (
    <div className={embedded ? undefined : 'row row-generated-media'}>
      <section
        className={'media-generation is-' + kind}
        aria-label={title}
        data-testid="media-generation"
        data-phase={phase}
        data-call={call}
        data-portrait={portrait || undefined}
      >
        <div className="media-stage" style={kind === 'audio' ? undefined : { aspectRatio: aspect }}>
          {url ? (
            kind === 'image' ? (
              <span className="media-picture">
                <MediaTrigger
                  kind="image"
                  src={url}
                  label={title}
                  onError={() => {
                    setError(t('media.playFailed'));
                  }}
                />
              </span>
            ) : (
              <ReplyPlayer
                generated
                kind={kind}
                src={url}
                label={title}
                host={t('media.save')}
                onSource={save}
                onError={() => {
                  setError(t('media.playFailed'));
                }}
              />
            )
          ) : (
            <>
              {active.has(phase) && <Wave />}
              <span
                className="media-status"
                role={active.has(phase) ? 'progressbar' : 'status'}
                aria-label={phaseText}
                aria-valuenow={percent}
              >
                {percent === undefined
                  ? phaseText
                  : format.number(percent / 100, { style: 'percent' })}
              </span>
            </>
          )}
        </div>
        <div className="media-caption">
          <span>
            {percent !== undefined ? phaseText + ' · ' : ''}
            {job?.billing === 'api' && job.provider ? job.provider + ' · ' : ''}
            {job?.model ? (displayModels[job.model] ?? job.model) : title}
            {job?.artifact?.width && job.artifact.height
              ? ` · ${format.number(job.artifact.width)} × ${format.number(job.artifact.height)}`
              : ''}
            {job?.ended !== undefined
              ? ' · ' +
                t('media.elapsed', {
                  seconds: format.number((job.ended - job.created) / 1000, {
                    maximumFractionDigits: 1,
                  }),
                })
              : ''}
            {typeof job?.credits === 'number'
              ? ' · ' + t('media.credits', { value: format.number(job.credits) })
              : ''}
          </span>
          <span className="media-actions">
            {job && ['queued', 'generating', 'downloading'].includes(phase) && (
              <button
                onClick={() => {
                  control('cancel');
                }}
              >
                {t(job.billing === 'api' ? 'media.route.pause' : 'media.cancel')}
              </button>
            )}
            {['paused', 'downloadFailed'].includes(phase) && (
              <button
                onClick={() => {
                  control('retry');
                }}
              >
                {t('media.retrieve')}
              </button>
            )}
            {job?.reason === 'unauthorized' && (
              <button
                onClick={() => {
                  void window.piarc.openSettings('providers').catch((e: unknown) => {
                    setError(reason(e));
                  });
                }}
              >
                {t('media.settingsLink')}
              </button>
            )}
            {url && (
              <>
                <button onClick={save} aria-label={t('media.save')} title={t('media.save')}>
                  <DownloadGlyph size={16} />
                </button>
                <button
                  aria-label={t('media.copyId')}
                  title={t('media.copyId')}
                  onClick={() => {
                    if (job)
                      void navigator.clipboard.writeText(job.id).catch((e: unknown) => {
                        setError(reason(e));
                      });
                  }}
                >
                  <CopyGlyph size={16} />
                </button>
                {kind !== 'audio' && view?.actions.prompt && (
                  <button
                    aria-label={t('media.edit')}
                    title={t('media.edit')}
                    onClick={() => {
                      setEditing((v) => !v);
                    }}
                  >
                    <PencilIcon size={16} />
                  </button>
                )}
              </>
            )}
          </span>
        </div>
        {job?.reason && <small>{t(reasonLabels[job.reason] ?? 'media.remoteIssue')}</small>}
        {error && (
          <div role="alert">
            {error}
            {job?.phase === 'completed' && (
              <button
                onClick={() => {
                  refresh((v) => v + 1);
                }}
              >
                {t('media.reopen')}
              </button>
            )}
          </div>
        )}
        {editing && job && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (edit.trim())
                view?.actions.prompt?.(t('media.editPrompt', { id: job.id, text: edit.trim() }));
              setEditing(false);
              setEdit('');
            }}
          >
            <input
              autoFocus
              className="input"
              aria-label={t('media.edit')}
              value={edit}
              onChange={(e) => {
                setEdit(e.currentTarget.value);
              }}
            />
            <button disabled={!edit.trim()}>{t('media.send')}</button>
          </form>
        )}
      </section>
    </div>
  );
}
const reasonLabels: Readonly<Record<string, MessageId>> = {
  unauthorized: 'media.auth',
  insufficientCredits: 'media.insufficient',
  rateLimited: 'media.rateLimit',
  deliveryUnknown: 'media.unknown',
  cancelSent: 'media.cancelSent',
  cancelUnconfirmed: 'media.cancelUnknown',
  lateCompletion: 'media.lateCompletion',
  downloadPaused: 'media.downloadPaused',
  localPause: 'media.route.localPause',
  contentRejected: 'media.route.refused',
  unsupportedEndpoint: 'media.route.unsupported',
  invalidMediaResponse: 'media.route.invalidResponse',
  authorizationChanged: 'media.auth',
};

const displayModels: Readonly<Record<string, string>> = {
  gen4_image: 'Gen-4 Image',
  'gen4.5': 'Gen-4.5',
  aleph2: 'Aleph 2',
  eleven_multilingual_v2: 'Eleven Multilingual v2',
};
