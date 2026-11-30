// All three pickers follow the same card, including when its pane moves or resizes.
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { useOverlayRect } from '../app/overlays.js';
import { documentWindow, useSurfaceDocument } from '../app/surface-document.js';

export function ComposerPanel({
  anchor,
  label,
  children,
  testId,
}: {
  readonly anchor: string;
  readonly label: string;
  readonly children: ReactNode;
  readonly testId?: string;
}) {
  const doc = useSurfaceDocument();
  const panel = useRef<HTMLDivElement>(null);
  useOverlayRect(panel);

  useLayoutEffect(() => {
    const surface = panel.current;
    const list = surface?.firstElementChild;
    if (!surface || !list) return;
    const updateFade = () => {
      surface.dataset.more = String(list.scrollHeight - list.scrollTop - list.clientHeight > 1);
    };
    updateFade();
    const observer = new (documentWindow(doc).ResizeObserver)(updateFade);
    observer.observe(list);
    list.addEventListener('scroll', updateFade);
    return () => {
      observer.disconnect();
      list.removeEventListener('scroll', updateFade);
    };
  }, [children, doc]);

  return createPortal(
    <div
      ref={panel}
      className="composer-panel"
      role="region"
      aria-label={label}
      style={{ positionAnchor: anchor }}
      data-testid={testId}
    >
      {children}
    </div>,
    doc.body,
  );
}
