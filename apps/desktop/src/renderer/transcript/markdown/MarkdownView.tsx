// Renders the worker's blocks and spans with React elements only (architecture sections 8.4 and
// 10.3): no innerHTML, raw HTML shown as text, links opened through the main process's
// confirmation (`window.piarc.openExternal`), media resolved by the owning surface. Blocks are
// memoized by identity, so while a message streams only its changed tail re-renders.
import { createContext, memo, useContext, type MouseEvent, type ReactNode } from 'react';

import { fitFileTable } from '../../files/markdown/table-fit.js';
import { fileLocation, openProjectFile } from '../../files/navigation.js';
import { TranscriptContext } from '../services.js';
import { revealBidi } from '../reveal.js';
import { useT } from '../../app/app-context.js';
import { ReplyMedia, ReplyMediaReady } from './ReplyMedia.js';
import { ReferenceFace } from './ReferenceFace.js';
import { lastSegment, referenceKind } from './reference.js';
import { ReplyTable } from './ReplyTable.js';
import { CodeBlock } from '../highlight/CodeBlock.js';
import { MarkdownMath } from '../../files/markdown/RichBlock.js';
import { ChatDiagram } from './ChatDiagram.js';
import { ProjectImage, RemoteImage, useProjectImage } from './ReplyImage.js';
import type { Align, Block, Span } from './ir.js';

// File documents opt into rich media and document-local navigation; chat keeps its own policy.
export const DocumentElements = createContext<{
  image: (source: string, alt: string) => ReactNode;
  rich: (kind: 'math' | 'mermaid', source: string, inline: boolean) => ReactNode;
  anchor: (name: string) => void;
  anchorId: (name: string) => string;
  checked?: (item: Extract<Block, { kind: 'list' }>['items'][number]) => boolean;
  task?: (item: Extract<Block, { kind: 'list' }>['items'][number]) => void;
} | null>(null);
function openLink(event: MouseEvent<HTMLAnchorElement>, href: string): void {
  event.preventDefault();
  window.piarc.openExternal(href).catch((error: unknown) => {
    console.error('[transcript] opening a link failed', error);
  });
}

function Link({
  href,
  projectTarget,
  className = 'md-link',
  title,
  children,
}: {
  href: string | null;
  projectTarget?: string | undefined;
  className?: string;
  title: string | null;
  children: ReactNode;
}) {
  const t = useT();
  const view = useContext(TranscriptContext);
  const files = view?.fileLinks;
  if (projectTarget && files?.root) {
    const target =
      projectTarget.startsWith('#L') && files.document
        ? files.document + projectTarget
        : projectTarget;
    const location =
      !projectTarget.startsWith('#') || files.document
        ? fileLocation(target, files.root, projectTarget.startsWith('#') ? '' : files.directory)
        : undefined;
    if (location)
      return (
        <button
          type="button"
          className={className + ' file-document-link'}
          title={revealBidi(title ?? projectTarget)}
          data-file-path={location.path}
          onClick={() => {
            openProjectFile(files.sessionId, location);
          }}
        >
          {children}
        </button>
      );
  }
  if (href === null) {
    return (
      <span className="md-link-blocked" title={t('markdown.linkBlocked')}>
        {children}
      </span>
    );
  }
  return (
    <a
      className={className}
      href={href}
      title={title ?? href}
      onClick={(event) => {
        if (view?.actions.openLink?.(href) === true) {
          event.preventDefault();
          return;
        }
        openLink(event, href);
      }}
    >
      {children}
    </a>
  );
}

function Spans({ spans }: { spans: readonly Span[] }): ReactNode {
  return spans.map((span, index) => <SpanView key={index} span={span} />);
}

function SpanView({ span }: { span: Span }): ReactNode {
  const document = useContext(DocumentElements);
  const mediaReady = useContext(ReplyMediaReady);
  switch (span.kind) {
    case 'math':
      return document ? (
        document.rich('math', span.text, true)
      ) : (
        <MarkdownMath source={span.text} inline />
      );
    case 'note':
      return (
        <sup data-anchor={'fnref-' + span.label}>
          <a
            className="markdown-anchor"
            href={'#' + (document?.anchorId('fn-' + span.label) ?? '')}
            onClick={(event) => {
              event.preventDefault();
              document?.anchor('fn-' + span.label);
            }}
          >
            {span.number}
          </a>
        </sup>
      );
    case 'text':
      return span.text;
    case 'strong':
      return (
        <strong>
          <Spans spans={span.children} />
        </strong>
      );
    case 'emphasis':
      return (
        <em>
          <Spans spans={span.children} />
        </em>
      );
    case 'mark':
    case 'sup':
    case 'sub':
    case 'u': {
      const Tag = span.kind;
      return (
        <Tag>
          <Spans spans={span.children} />
        </Tag>
      );
    }
    case 'delete':
      return (
        <del>
          <Spans spans={span.children} />
        </del>
      );
    case 'code':
      return <code className="md-inline-code">{span.text}</code>;
    case 'break':
      return <br />;
    case 'link':
      if (mediaReady && !document && !span.children.some((child) => child.kind === 'image')) {
        const kind = referenceKind(
          span.href ? new URL(span.href).pathname : (span.projectTarget ?? ''),
        );
        if (kind === 'image' || kind === 'audio' || kind === 'video')
          return <StandaloneReference span={span} />;
      }
      if (document && span.documentAnchor)
        return (
          <button
            type="button"
            className="markdown-anchor"
            onClick={() => {
              document.anchor(span.documentAnchor ?? '');
            }}
          >
            <Spans spans={span.children} />
          </button>
        );
      return (
        <Link href={span.href} projectTarget={span.projectTarget} title={span.title}>
          <Spans spans={span.children} />
        </Link>
      );
    case 'image':
      if (document && span.documentSource) return document.image(span.documentSource, span.alt);
      return <ImageSpan span={span} />;
    case 'html':
      return <span className="md-raw-html">{span.text}</span>;
  }
}

type LinkSpan = Extract<Span, { kind: 'link' }>;
function openMediaSource(href: string) {
  void window.piarc.openExternal(href).catch((error: unknown) => {
    console.error('[transcript] cannot open media source', error);
  });
}

/** Standalone links can use a source line and a reading title without interrupting prose. */
function StandaloneReference({ span }: { span: LinkSpan }) {
  const t = useT(),
    view = useContext(TranscriptContext),
    files = view?.fileLinks;
  const url = span.href && /^https?:/iu.test(span.href) ? new URL(span.href) : undefined;
  const location =
    files?.root && span.projectTarget
      ? fileLocation(span.projectTarget, files.root, files.directory)
      : undefined;
  const path = url?.pathname ?? location?.path;
  if (!path)
    return (
      <Link href={span.href} projectTarget={span.projectTarget} title={span.title}>
        <Spans spans={span.children} />
      </Link>
    );
  const inferred = referenceKind(path);
  const kind = location && inferred === 'web' ? 'document' : inferred;
  const plain =
    span.children.length === 1 && span.children[0]?.kind === 'text'
      ? span.children[0].text
      : undefined;
  const name = plain && plain !== span.href ? plain : lastSegment(path) || (url?.host ?? path);
  const open = () => {
    if (location && files) openProjectFile(files.sessionId, location);
    else if (url && view?.actions.openLink?.(url.href) !== true) openMediaSource(url.href);
  };
  if (
    (kind === 'image' || kind === 'audio' || kind === 'video') &&
    files &&
    (location || (url?.protocol === 'https:' && !url.username && !url.password))
  ) {
    return (
      <ReplyMedia
        key={url?.href ?? path}
        source={url?.href ?? path}
        label={revealBidi(name)}
        kind={kind}
        local={!!location}
        onOpen={open}
      />
    );
  }
  const page = url?.hash.match(/^#page=(\d+)$/iu)?.[1];
  const extension = /\.([a-z0-9]+)$/iu.exec(path)?.[1]?.toUpperCase();
  const meta = [
    kind === 'document' ? extension : '',
    page ? t('reply.reference.page', { page }) : '',
    location?.line
      ? 'L' + String(location.line) + (location.endLine ? '–L' + String(location.endLine) : '')
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <Link
      href={span.href}
      projectTarget={span.projectTarget}
      title={span.title}
      className="reply-reference"
    >
      <ReferenceFace
        kind={kind}
        source={url?.host ?? path}
        meta={meta}
        title={plain === undefined ? <Spans spans={span.children} /> : revealBidi(name)}
        excerpt={span.title && span.title !== name ? span.title : undefined}
      />
    </Link>
  );
}

/** Project and public image previews in replies; other surfaces keep their link policy. */
function ImageSpan({ span }: { readonly span: Extract<Span, { kind: 'image' }> }) {
  const t = useT();
  const local = useProjectImage(span.projectTarget);
  const ready = useContext(ReplyMediaReady),
    view = useContext(TranscriptContext);
  const link = (
    <Link href={span.href} projectTarget={span.projectTarget} title={span.title}>
      <span className="md-image-label">
        {t('markdown.image', {
          name: span.alt === '' ? (span.href ?? span.projectTarget ?? '') : span.alt,
        })}
      </span>
    </Link>
  );
  if (local !== undefined) return <ProjectImage path={local} alt={span.alt} fallback={link} />;
  if (span.href !== null && /^https?:/iu.test(span.href)) {
    const url = new URL(span.href);
    if (ready && view?.fileLinks && url.protocol === 'https:' && !url.username && !url.password) {
      return (
        <ReplyMedia
          key={url.href}
          source={url.href}
          label={revealBidi(span.alt || lastSegment(url.pathname) || url.host)}
          kind="image"
          onOpen={() => {
            openMediaSource(url.href);
          }}
        />
      );
    }
    return <RemoteImage href={span.href} alt={span.alt} />;
  }
  return link;
}

function ParagraphContent({ spans, reply }: { spans: readonly Span[]; reply: boolean }) {
  const first = spans[0];
  // Citation paragraphs often carry a short prefix and several separated sources.
  const citations =
    reply &&
    spans.some((s) => s.kind === 'link') &&
    spans.length > 1 &&
    spans.every(
      (s, index) =>
        (s.kind === 'link' &&
          !!s.href &&
          /^https?:/iu.test(s.href) &&
          s.children.every((child) => child.kind === 'text')) ||
        s.kind === 'break' ||
        (s.kind === 'text' &&
          (/^[\s·•,，、;；|]+$/u.test(s.text) ||
            (index === 0 &&
              /^(?:来源|参考(?:资料|来源|链接)?|sources?|references?)\s*[:：]\s*$/iu.test(
                s.text.trim(),
              )))),
    );
  if (citations)
    return (
      <span className="reply-citations">
        {spans.map((s, i) =>
          s.kind === 'link' ? (
            <Link key={i} href={s.href} title={s.title}>
              <Spans spans={s.children} />
            </Link>
          ) : (
            <SpanView key={i} span={s} />
          ),
        )}
      </span>
    );
  if (reply && first?.kind === 'link' && spans.length === 1) {
    const image = first.children[0];
    if (first.children.length === 1 && image?.kind === 'image') {
      return (
        <span className="reply-linked-image">
          <ImageSpan span={image} />
          <Link href={first.href} title={first.title} projectTarget={first.projectTarget}>
            {first.title ?? first.href ?? first.projectTarget}
          </Link>
        </span>
      );
    }
    return <StandaloneReference span={first} />;
  }
  if (
    reply &&
    spans.length > 1 &&
    spans.filter((s) => s.kind === 'image').length > 1 &&
    spans.every(
      (s) => s.kind === 'image' || s.kind === 'break' || (s.kind === 'text' && !s.text.trim()),
    )
  ) {
    return (
      <span className="reply-gallery">
        {spans.map((s, i) => (s.kind === 'image' ? <ImageSpan key={i} span={s} /> : null))}
      </span>
    );
  }
  return <Spans spans={spans} />;
}

function standaloneImage(block: Block | undefined) {
  const span = block?.kind === 'paragraph' && block.spans.length === 1 ? block.spans[0] : undefined;
  return span?.kind === 'image' ? span : undefined;
}

/** `tight`: the items of a tight list, whose paragraphs render without paragraph spacing. */
function Blocks({
  blocks,
  tight = false,
  reply,
}: {
  blocks: readonly Block[];
  tight?: boolean;
  reply: boolean;
}): ReactNode {
  const nodes: ReactNode[] = [];
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index];
    if (!block) continue;
    const first = reply && standaloneImage(block);
    if (first && standaloneImage(blocks[index + 1])) {
      const key = index,
        images = [first];
      let next;
      while ((next = standaloneImage(blocks[index + 1]))) {
        images.push(next);
        index++;
      }
      nodes.push(
        <div key={key} className="reply-gallery">
          {images.map((image, i) => (
            <ImageSpan key={i} span={image} />
          ))}
        </div>,
      );
    } else {
      nodes.push(
        tight && block.kind === 'paragraph' ? (
          <ParagraphContent key={index} spans={block.spans} reply={reply} />
        ) : (
          <BlockView key={index} block={block} reply={reply} />
        ),
      );
    }
  }
  return nodes;
}

const BlockView = memo(function BlockView({
  block,
  reply,
}: {
  block: Block;
  reply: boolean;
}): ReactNode {
  const t = useT(),
    document = useContext(DocumentElements);
  switch (block.kind) {
    case 'paragraph':
      return (
        <p>
          <ParagraphContent spans={block.spans} reply={reply} />
        </p>
      );
    case 'heading': {
      const level = Math.min(6, Math.max(1, block.level));
      const content = <Spans spans={block.spans} />;
      switch (level) {
        case 1:
          return <h1>{content}</h1>;
        case 2:
          return <h2>{content}</h2>;
        case 3:
          return <h3>{content}</h3>;
        case 4:
          return <h4>{content}</h4>;
        case 5:
          return <h5>{content}</h5>;
        default:
          return <h6>{content}</h6>;
      }
    }
    case 'code':
      if (block.lang === 'mermaid')
        return document ? (
          document.rich('mermaid', block.text, false)
        ) : (
          <ChatDiagram lang={block.lang} source={block.text} complete={block.complete} />
        );
      if (block.lang === 'math' || block.lang === 'latex')
        return document ? (
          document.rich('math', block.text, false)
        ) : block.complete ? (
          <MarkdownMath source={block.text} inline={false} />
        ) : (
          <CodeBlock lang={block.lang} code={block.text} complete={false} reply={reply} />
        );
      return (
        <CodeBlock
          lang={block.lang}
          code={block.text}
          complete={block.complete}
          reply={reply}
          filename={block.filename}
          emphasis={block.emphasis}
        />
      );
    case 'list': {
      const items = block.items.map((item, index) => (
        <li key={index} className={item.checked === null ? undefined : 'md-task'}>
          {item.checked === null ? null : (
            <input
              type="checkbox"
              checked={document?.checked?.(item) ?? item.checked}
              disabled={!document?.task || item.sourceLine === undefined}
              onChange={() => {
                document?.task?.(item);
              }}
              aria-label={t(
                (document?.checked?.(item) ?? item.checked) ? 'markdown.taskDone' : 'markdown.task',
              )}
            />
          )}
          <Blocks blocks={item.blocks} tight={!block.loose} reply={reply} />
        </li>
      ));
      const className = block.loose ? 'md-list md-loose' : 'md-list';
      return block.ordered ? (
        <ol className={className} start={block.start}>
          {items}
        </ol>
      ) : (
        <ul className={className}>{items}</ul>
      );
    }
    case 'blockquote':
      return (
        <blockquote>
          <Blocks blocks={block.blocks} reply={reply} />
        </blockquote>
      );
    case 'table': {
      const table = (
        <table>
          <thead>
            <tr>
              {block.header.map((cell, index) => (
                <th scope="col" key={index} className={alignClass(block.align[index])}>
                  <Spans spans={cell} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {block.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, index) => (
                  <td key={index} className={alignClass(block.align[index])}>
                    <Spans spans={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
      if (reply) return <ReplyTable block={block}>{table}</ReplyTable>;
      return (
        <div
          className="md-table-wrap"
          ref={
            document
              ? (frame) => {
                  const table = frame?.querySelector('table');
                  return frame && table ? fitFileTable(frame, table) : undefined;
                }
              : undefined
          }
        >
          {table}
        </div>
      );
    }
    case 'rule':
      return <hr />;
    case 'html':
      return <pre className="md-raw-html-block">{block.text}</pre>;
  }
});

function alignClass(align: Align | undefined): string | undefined {
  return align === null || align === undefined ? undefined : `md-align-${align}`;
}

/** A message's blocks. */
export const MarkdownView = memo(function MarkdownView({
  blocks,
  reply = false,
  mediaReady = false,
}: {
  blocks: readonly Block[];
  reply?: boolean;
  mediaReady?: boolean;
}) {
  return (
    <div className="md">
      <ReplyMediaReady.Provider value={reply && mediaReady}>
        <Blocks blocks={blocks} reply={reply} />
      </ReplyMediaReady.Provider>
    </div>
  );
});
