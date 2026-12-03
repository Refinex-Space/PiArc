import { useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useApp } from '../app/app-context.js';
import { useSurfaceDocument } from '../app/surface-document.js';
import { dataUrlBytes, canvasBlob } from '../browser/images.js';
import { addImageToChat, openAttachmentTab } from '../files/navigation.js';
import { MenuPopup, useMenu } from '../shell/Menu.js';
import { reason } from '../shell/errors.js';
import { useUi } from '../shell/ui.js';

async function clipboardPng(file: File, doc: Document): Promise<Blob> {
  if (file.type === 'image/png') return file;
  const pixels = await createImageBitmap(file);
  try {
    const canvas = doc.createElement('canvas');
    canvas.width = pixels.width;
    canvas.height = pixels.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    context.drawImage(pixels, 0, 0);
    return await canvasBlob(canvas, 'image/png');
  } finally {
    pixels.close();
  }
}

export function SentImageMenu({
  sessionId,
  imageKey,
  name,
  grant,
  children,
}: {
  sessionId: string;
  imageKey: string;
  name: string;
  grant: string;
  children: ReactNode;
}) {
  const { t, platform } = useApp();
  const doc = useSurfaceDocument();
  const ui = useUi();
  const menu = useMenu();
  const wrapper = useRef<HTMLSpanElement>(null);
  const report = (error: unknown) => {
    ui.addToast({ sessionId, text: t('files.failed', { reason: reason(error) }) });
  };
  const read = async () => {
    const data = await window.piarc.sessionAttachmentAction(sessionId, grant, 'read', name);
    return new File([dataUrlBytes(data)], name, { type: data.slice(5, data.indexOf(';')) });
  };
  const add = async () => {
    const file = await read();
    if (!addImageToChat(sessionId, file)) throw new Error(t('transcript.image.noDraft'));
  };
  function open(x: number, y: number) {
    const button = wrapper.current?.querySelector('button');
    button?.focus({ preventScroll: true });
    menu.openAt(x, y, button ?? undefined);
  }
  return (
    <span
      className="attachment-preview"
      ref={wrapper}
      onContextMenu={(event) => {
        if (!event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        if (!event.clientX && !event.clientY) open(rect.left, rect.bottom);
        else open(event.clientX, event.clientY);
      }}
      onKeyDown={(event) => {
        if (
          !event.currentTarget.contains(event.target as Node) ||
          !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        open(rect.left, rect.bottom);
      }}
    >
      {children}
      {menu.open &&
        createPortal(
          <div className="sent-image-menu">
            <MenuPopup
              label={name}
              at={menu.open}
              onClose={menu.close}
              items={[
                {
                  id: 'image-tab',
                  label: t('transcript.image.openTab'),
                  run: () => {
                    openAttachmentTab(sessionId, { key: imageKey, name });
                  },
                },
                {
                  id: 'image-attach',
                  label: t('terminal.addToChat'),
                  run: () => {
                    void add().catch(report);
                  },
                },
                {
                  id: 'image-copy',
                  label: t('browser.menu.copyImage'),
                  run: () => {
                    const copy = async () => {
                      await navigator.clipboard.write([
                        new ClipboardItem({
                          'image/png': read().then((file) => clipboardPng(file, doc)),
                        }),
                      ]);
                    };
                    void copy().catch(report);
                  },
                },
                {
                  id: 'image-reveal',
                  label: t(platform === 'darwin' ? 'skills.revealMac' : 'skills.revealWin'),
                  run: () => {
                    void window.piarc
                      .sessionAttachmentAction(sessionId, grant, 'reveal', name)
                      .catch(report);
                  },
                },
                {
                  id: 'image-save',
                  label: t('transcript.image.saveCopy'),
                  run: () => {
                    void window.piarc
                      .sessionAttachmentAction(sessionId, grant, 'save', name)
                      .catch(report);
                  },
                },
              ]}
            />
          </div>,
          doc.body,
        )}
    </span>
  );
}
