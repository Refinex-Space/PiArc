import { useT } from '../app/app-context.js';
import { useSessionImage } from '../transcript/use-session-image.js';
import { MediaTrigger } from './markdown/MediaTrigger.js';
import type { ImageTab } from './file-tabs.js';

/** An attachment owns a fresh image grant while its read-only tab is visible. */
export function AttachmentTab({ sessionId, image }: { sessionId: string; image: ImageTab }) {
  const t = useT();
  const { url, failed } = useSessionImage(sessionId, image.key);
  return (
    <div className="files-attachment-view" data-testid="file-attachment-view">
      {url ? (
        <MediaTrigger kind="image" src={url} label={image.name} />
      ) : failed ? (
        <span role="alert">{t('files.md.imageMissing', { name: image.name })}</span>
      ) : null}
    </div>
  );
}
