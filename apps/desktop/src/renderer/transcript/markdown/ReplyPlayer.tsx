import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useT } from '../../app/app-context.js';
import {
  AudioGlyph,
  ExpandIcon,
  RestoreIcon,
  PauseGlyph,
  PreviewIcon,
  VolumeGlyph,
  MutedGlyph,
  SeekTenGlyph,
  OpenToolIcon,
} from '../../shell/icons.js';

function clock(seconds: number) {
  const total = Math.floor(Number.isFinite(seconds) ? seconds : 0);
  return String(Math.floor(total / 60)) + ':' + String(total % 60).padStart(2, '0');
}
export function ReplyPlayer({
  kind,
  src,
  label,
  host,
  onSource,
  generated = false,
  onError,
}: {
  kind: 'audio' | 'video';
  src: string;
  label: string;
  host: string;
  generated?: boolean;
  onSource: () => void;
  onError: () => void;
}) {
  const t = useT(),
    media = useRef<HTMLMediaElement | null>(null),
    stage = useRef<HTMLSpanElement>(null);
  const [playing, setPlaying] = useState(false),
    [duration, setDuration] = useState(0),
    [time, setTime] = useState(0),
    [muted, setMuted] = useState(false),
    [volume, setVolume] = useState(1);
  const [idle, setIdle] = useState(false);
  const idleTimer = useRef<number | undefined>(undefined);
  const awaken = () => {
    setIdle(false);
    window.clearTimeout(idleTimer.current);
    if (kind === 'video')
      idleTimer.current = window.setTimeout(() => {
        setIdle(true);
      }, 1800);
  };
  useEffect(
    () => () => {
      window.clearTimeout(idleTimer.current);
    },
    [],
  );
  useEffect(() => {
    const el = media.current;
    if (!generated || !el) return;
    const doc = el.ownerDocument;
    const pauseHidden = () => {
      if (doc.hidden) el.pause();
    };
    const onlyThis = (e: Event) => {
      if (e.target !== el && e.target instanceof HTMLMediaElement) el.pause();
    };
    const view = new IntersectionObserver(([entry]) => {
      if (entry && !entry.isIntersecting && !stage.current?.matches(':popover-open')) el.pause();
    });
    if (stage.current) view.observe(stage.current);
    doc.addEventListener('visibilitychange', pauseHidden);
    doc.addEventListener('play', onlyThis, true);
    return () => {
      view.disconnect();
      doc.removeEventListener('visibilitychange', pauseHidden);
      doc.removeEventListener('play', onlyThis, true);
      el.pause();
    };
  }, [generated, src]);
  const [expanded, setExpanded] = useState(false);
  const setPosition = (value: number) => {
    if (media.current && duration > 0) {
      const next = Math.max(0, Math.min(duration, value));
      media.current.currentTime = next;
      setTime(next);
    }
  };
  const toggle = () => {
    const el = media.current;
    if (!el) return;
    if (!el.paused) el.pause();
    else
      void el.play().catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === 'AbortError')) onError();
      });
  };
  const mute = () => {
    if (media.current) media.current.muted = !media.current.muted;
  };
  const screen = () => {
    const node = stage.current;
    if (!node) return;
    if (node.matches(':popover-open')) {
      node.hidePopover();
      node.removeAttribute('popover');
      setExpanded(false);
    } else {
      // Use the window's top layer so the same decoder, playhead and volume survive
      // expansion. This also works in Electron's deny-by-default fullscreen policy.
      node.setAttribute('popover', 'manual');
      node.showPopover();
      setExpanded(true);
    }
    node.querySelector<HTMLButtonElement>('.reply-screen')?.focus({ preventScroll: true });
  };
  const Tag = kind;
  const playLabel = t(playing ? 'reply.media.pause' : 'reply.media.play');
  const silent = muted || volume === 0;
  const muteLabel = t(silent ? 'reply.media.unmute' : 'reply.media.mute');
  const source = (
    <button type="button" className="player-source-link" title={host} onClick={onSource}>
      <span>{host}</span>
      <OpenToolIcon size={12} />
    </button>
  );
  const sound = (
    <span className="player-volume">
      <input
        className="player-range"
        type="range"
        min="0"
        max="1"
        step="0.01"
        value={muted ? 0 : volume}
        aria-label={t('reply.media.volume')}
        aria-valuetext={String(Math.round((muted ? 0 : volume) * 100)) + '%'}
        style={{ '--played': String((muted ? 0 : volume) * 100) + '%' } as CSSProperties}
        onChange={(e) => {
          const el = media.current;
          if (el) {
            el.volume = e.currentTarget.valueAsNumber;
            el.muted = false;
          }
        }}
      />
      <button
        type="button"
        className="reply-mute"
        aria-label={muteLabel}
        title={muteLabel}
        onClick={() => {
          const el = media.current;
          if (el?.volume === 0) {
            el.volume = 1;
            el.muted = false;
          } else mute();
        }}
      >
        {silent ? <MutedGlyph /> : <VolumeGlyph />}
      </button>
    </span>
  );
  const transport = (
    <span className="player-transport">
      {!generated && (
        <button
          type="button"
          aria-label={t('reply.media.back')}
          title={t('reply.media.back')}
          disabled={!duration}
          onClick={() => {
            setPosition((media.current?.currentTime ?? time) - 10);
          }}
        >
          <SeekTenGlyph />
        </button>
      )}
      <button
        type="button"
        className="reply-play"
        aria-label={playLabel}
        title={playLabel}
        onClick={toggle}
      >
        {playing ? <PauseGlyph size={20} /> : <PreviewIcon size={20} />}
      </button>
      {!generated && (
        <button
          type="button"
          aria-label={t('reply.media.forward')}
          title={t('reply.media.forward')}
          disabled={!duration}
          onClick={() => {
            setPosition((media.current?.currentTime ?? time) + 10);
          }}
        >
          <SeekTenGlyph forward />
        </button>
      )}
    </span>
  );
  const timeline = (
    <span className="player-timeline">
      <span>{clock(time)}</span>
      <input
        className="player-range"
        type="range"
        min={0}
        max={duration || 1}
        step="0.1"
        value={Math.min(time, duration)}
        aria-label={t('reply.media.position')}
        aria-valuetext={clock(time)}
        disabled={!duration}
        style={
          { '--played': String(duration ? (time / duration) * 100 : 0) + '%' } as CSSProperties
        }
        onChange={(e) => {
          setPosition(e.currentTarget.valueAsNumber);
        }}
      />
      <span>
        {duration ? (kind === 'audio' ? '−' + clock(duration - time) : clock(duration)) : '–:––'}
      </span>
    </span>
  );
  return (
    <span
      className={'reply-player is-' + kind}
      ref={stage}
      data-quiet={(kind === 'video' && playing && idle) || undefined}
      onPointerMove={kind === 'video' ? awaken : undefined}
      onPointerLeave={() => {
        if (kind === 'video') setIdle(true);
      }}
      role={expanded ? 'dialog' : 'group'}
      aria-modal={expanded || undefined}
      aria-label={label}
      onKeyDown={(e) => {
        awaken();
        if (e.key === 'Escape' && stage.current?.matches(':popover-open')) {
          e.preventDefault();
          e.stopPropagation();
          screen();
          return;
        }
        if (e.key === 'Tab' && stage.current?.matches(':popover-open')) {
          const controls = [
            ...stage.current.querySelectorAll<HTMLElement>(
              'button:not(:disabled),input:not(:disabled)',
            ),
          ];
          const end = e.shiftKey ? controls[0] : controls.at(-1);
          if (e.target === end) {
            e.preventDefault();
            (e.shiftKey ? controls.at(-1) : controls[0])?.focus();
          }
        }
        if (!(e.target instanceof HTMLButtonElement) || e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          setPosition(time + (e.key === 'ArrowRight' ? 10 : -10));
        }
        if (e.key.toLowerCase() === 'm') {
          e.preventDefault();
          mute();
        }
        if (kind === 'video' && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          screen();
        }
      }}
    >
      <Tag
        ref={(el) => {
          media.current = el;
        }}
        src={src}
        onClick={
          kind === 'video'
            ? () => {
                awaken();
                toggle();
              }
            : undefined
        }
        preload="metadata"
        playsInline
        aria-label={label}
        onError={onError}
        onPlay={() => {
          setPlaying(true);
          awaken();
        }}
        onPause={() => {
          setPlaying(false);
        }}
        onEnded={() => {
          setPlaying(false);
        }}
        onDurationChange={(e) => {
          setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0);
        }}
        onTimeUpdate={(e) => {
          setTime(e.currentTarget.currentTime);
        }}
        onVolumeChange={(e) => {
          setMuted(e.currentTarget.muted);
          setVolume(e.currentTarget.volume);
        }}
      />
      {kind === 'video' ? (
        <>
          <span className="video-overlay">
            <span className="video-tools">
              <button
                type="button"
                className="reply-screen"
                aria-label={t(expanded ? 'reply.media.restore' : 'reply.media.fullscreen')}
                title={t(expanded ? 'reply.media.restore' : 'reply.media.fullscreen')}
                onClick={screen}
              >
                {expanded ? <RestoreIcon /> : <ExpandIcon />}
              </button>
              {sound}
            </span>
            {transport}
            <span className="video-legend">
              {!generated && (
                <>
                  <span className="player-title">{label}</span>
                  {source}
                </>
              )}
              {timeline}
            </span>
          </span>
        </>
      ) : generated ? (
        <span className="media-audio-transport">
          {transport}
          {timeline}
          {sound}
        </span>
      ) : (
        <>
          <span className="reply-audio-heading">
            <span className="reply-audio-art">
              <AudioGlyph size={20} />
            </span>
            <span className="player-track">
              <span className="player-title">{label}</span>
              {source}
            </span>
          </span>
          {timeline}
          <span className="audio-transport">
            {transport}
            {sound}
          </span>
        </>
      )}
    </span>
  );
}
