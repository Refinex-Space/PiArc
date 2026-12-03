// A passive local URL is acquired only for a visible, finished reply. Releasing a card also
// releases its bytes. The original address remains usable when the origin rejects an embed.
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { ReplyMediaKind } from '../../../shared/ipc.js';
import { useT } from '../../app/app-context.js';
import { MediaTrigger } from '../../files/markdown/MediaTrigger.js';
import { ImageGlyph, AudioGlyph, VideoGlyph, OpenToolIcon } from '../../shell/icons.js';
import { TranscriptContext } from '../services.js';
import { revealBidi } from '../reveal.js';
import { ReplyPlayer } from './ReplyPlayer.js';

export const ReplyMediaReady = createContext(false);
export function ReplyMedia({
  source,
  label,
  kind,
  local,
  onOpen,
}: {
  source: string;
  label: string;
  kind: ReplyMediaKind;
  local?: boolean;
  onOpen: () => void;
}) {
  const t = useT(),
    session = useContext(TranscriptContext)?.fileLinks?.sessionId;
  const ready = useContext(ReplyMediaReady);
  const node = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false),
    [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false),
    [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!ready || !session || !node.current) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(node.current);
    return () => {
      observer.disconnect();
    };
  }, [ready, session]);
  useEffect(() => {
    if (!visible || !ready || !session) return;
    let live = true,
      granted = '';
    const preview = (release?: string) =>
      local
        ? window.piarc.projectFilePreview(session, source, release ? 'release' : 'media', release)
        : window.piarc.replyMediaPreview(session, source, kind, release);
    const release = (address: string) => {
      void preview(address).catch((e: unknown) => {
        console.warn('[transcript] media release failed', e);
      });
    };
    setUrl('');
    setFailed(false);
    void preview().then(
      (address) => {
        if (live) {
          granted = address;
          setUrl(address);
        } else release(address);
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
      if (granted) release(granted);
    };
  }, [source, kind, session, visible, ready, local, attempt]);
  const Mark = kind === 'image' ? ImageGlyph : kind === 'audio' ? AudioGlyph : VideoGlyph;
  const host = revealBidi(local ? source : new URL(source).host);
  return (
    <span
      ref={node}
      className={'reply-media reply-media-' + kind}
      data-testid={kind === 'image' && !local ? 'remote-image' : 'reply-media'}
    >
      {url && !failed ? (
        kind === 'image' ? (
          <MediaTrigger
            src={url}
            kind="image"
            label={label}
            onError={() => {
              setFailed(true);
            }}
          />
        ) : (
          <ReplyPlayer
            host={host}
            onSource={onOpen}
            kind={kind}
            src={url}
            label={label}
            onError={() => {
              setFailed(true);
            }}
          />
        )
      ) : (
        <span className="reply-media-placeholder" data-failed={failed || undefined}>
          <Mark size={20} />
          {failed && <span>{t('reply.media.unavailable')}</span>}
          {failed && (
            <button
              type="button"
              onClick={() => {
                setAttempt((n) => n + 1);
              }}
            >
              {t('files.retry')}
            </button>
          )}
        </span>
      )}
      {(!url || failed || kind === 'image') && (
        <button
          type="button"
          className="reply-media-source"
          onClick={onOpen}
          title={revealBidi(source)}
        >
          <span className="reply-media-caption">{label}</span>
          <span className="reply-source-host">
            {host}
            <OpenToolIcon size={12} />
          </span>
        </button>
      )}
    </span>
  );
}
