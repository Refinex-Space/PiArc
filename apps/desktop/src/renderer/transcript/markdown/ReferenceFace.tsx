import type { ReactNode } from 'react';
import {
  AudioGlyph,
  FileGlyph,
  GlobeIcon,
  ImageGlyph,
  OpenToolIcon,
  VideoGlyph,
} from '../../shell/icons.js';
import { revealBidi } from '../reveal.js';
import type { ReferenceKind } from './reference.js';

export const referenceIcons = {
  audio: AudioGlyph,
  video: VideoGlyph,
  document: FileGlyph,
  web: GlobeIcon,
  image: ImageGlyph,
};

export function ReferenceFace({
  kind,
  title,
  source,
  excerpt,
  meta,
}: {
  kind: ReferenceKind;
  title: ReactNode;
  source: string;
  excerpt?: string | undefined;
  meta?: string | undefined;
}) {
  const Icon = referenceIcons[kind];
  return (
    <span className="reference-face" data-kind={kind}>
      <span className="reference-mark">
        <Icon size={16} />
      </span>
      <span className="reference-copy">
        <span className="reply-source-host">
          {revealBidi(source)}
          {meta && <span className="reference-meta">{meta}</span>}
        </span>
        <span className="reference-title">{title}</span>
        {excerpt && <span className="reference-excerpt">{revealBidi(excerpt)}</span>}
      </span>
      <span className="reference-open">
        <OpenToolIcon size={16} />
      </span>
    </span>
  );
}
