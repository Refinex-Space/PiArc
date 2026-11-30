import { useEffect, useState } from 'react';
import { MediaTrigger } from '../files/markdown/MediaTrigger.js';
import { ImageGlyph } from '../shell/icons.js';
import { useSessionImage } from '../transcript/use-session-image.js';
import type { AttachmentChip } from '../store/transcript.js';

export function AttachmentImage({
  attachment,
  sessionId,
}: {
  attachment: AttachmentChip;
  sessionId?: string | undefined;
}) {
  const { file, imageKey, mimeType, name } = attachment;
  const { url } = useSessionImage(sessionId, imageKey);
  const [local, setLocal] = useState<string>();
  useEffect(() => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setLocal(reader.result);
    };
    reader.readAsDataURL(file.type === mimeType ? file : file.slice(0, file.size, mimeType));
    return () => {
      reader.abort();
    };
  }, [file, mimeType]);
  const src = file ? local : url;
  const [broken, setBroken] = useState<string>();
  if (!src || src === broken)
    return (
      <span className="attachment-chip-icon" aria-hidden="true">
        <ImageGlyph size={20} />
      </span>
    );
  return (
    <span className="attachment-preview">
      <MediaTrigger
        src={src}
        label={name}
        kind="image"
        onError={() => {
          setBroken(src);
        }}
      />
    </span>
  );
}
