import { lazy, Suspense, useMemo, type ReactNode } from 'react';

import { useT } from '../../app/app-context.js';
import { FileCodeCornerIcon, FileGlyph } from '../../shell/icons.js';
import { revealBidi } from '../reveal.js';
import { CopyIconButton } from '../rows/parts.js';
import { fencePresentation, HIGHLIGHT_MAX_CHARS } from './languages.js';

// Load the file tree's bundled icon catalog only when the reply needs a file-type mark.
const FileType = lazy(async () => ({
  default: (await import('../../files/tree-row.js')).TreeTypeIcon,
}));

export function ReplyCodeFrame({
  lang,
  filename,
  emphasis,
  code,
  complete,
  highlight,
  children,
}: {
  lang: string | null;
  filename?: string | undefined;
  emphasis?: readonly (readonly [number, number])[] | undefined;
  code: string;
  complete: boolean;
  highlight: string;
  children: ReactNode;
}) {
  const t = useT();
  const plain = !lang || /^(?:plain(?:text)?|text|txt)$/iu.test(lang);
  const presentation = fencePresentation(lang);
  const label = revealBidi(
    filename ?? (plain ? t('md.edit.plainText') : (presentation?.[0] ?? lang)),
  );
  const type = presentation?.[1];
  const iconFile =
    filename?.split(/[\\/]/u).at(-1) ??
    (type && (type === 'Dockerfile' || type === 'Makefile' ? type : 'code.' + type));
  const numbered = !plain && code.length <= HIGHLIGHT_MAX_CHARS;
  return (
    <div
      className="md-code reply-code"
      data-testid="code-block"
      data-language={lang ?? ''}
      data-complete={complete}
      data-highlight={highlight}
    >
      <div className="reply-code-head">
        <ReplyCodeTitle label={label} iconFile={iconFile} plain={plain} />
        {complete && (
          <CopyIconButton
            size="sm"
            label={t('transcript.copyCode')}
            text={() => code}
            testId="code-copy"
          />
        )}
      </div>
      <ReplyCodeBody label={label} code={code} numbered={numbered} emphasis={emphasis}>
        {children}
      </ReplyCodeBody>
    </div>
  );
}

export function ReplyCodeTitle({
  label,
  iconFile,
  plain = false,
}: {
  label: string;
  iconFile?: string | undefined;
  plain?: boolean;
}) {
  const fallback = plain ? <FileGlyph /> : <FileCodeCornerIcon />;
  return (
    <>
      <span className="reply-code-type" aria-hidden="true">
        {iconFile ? (
          <Suspense fallback={fallback}>
            <FileType name={iconFile} directory={false} open={false} />
          </Suspense>
        ) : (
          fallback
        )}
      </span>
      <span className="reply-code-title" title={label}>
        {label}
      </span>
    </>
  );
}

export function ReplyCodeBody({
  label,
  code,
  numbered,
  emphasis,
  children,
}: {
  label: string;
  code: string;
  numbered: boolean;
  emphasis?: readonly (readonly [number, number])[] | undefined;
  children: ReactNode;
}) {
  const count = useMemo(
    () => (numbered || emphasis?.length ? code.split('\n').length : 0),
    [code, numbered, emphasis],
  );
  // One decorative text run for the gutter keeps streaming plain text inexpensive. Numbers
  // live outside <code> and never enter the DOM text or a clipboard selection.
  const numbers = useMemo(
    () => (numbered ? Array.from({ length: count }, (_, i) => String(i + 1)).join('\n') : ''),
    [numbered, count],
  );
  return (
    <pre className="reply-code-pre" role="group" aria-label={label} tabIndex={0}>
      <span className="reply-code-sheet">
        {emphasis?.map(
          ([first, last], i) =>
            first <= count && (
              <span
                key={i}
                className="reply-code-emphasis"
                aria-hidden="true"
                style={{
                  insetBlockStart: String(first - 1) + 'lh',
                  blockSize: String(Math.min(last, count) - first + 1) + 'lh',
                }}
              />
            ),
        )}
        {numbered && <span aria-hidden="true" className="reply-code-gutter" data-lines={numbers} />}
        <code>{children}</code>
      </span>
    </pre>
  );
}
