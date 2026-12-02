// One session in the sidebar: badge, title, pinned and archived marks, and its actions (menu
// button or right click): rename in place, pin, archive, delete (confirmed by the main process).
import { useHumanSteps } from '../browser/attention.js';
import { revealBidi } from '../transcript/reveal.js';
import { showPanel } from './registry.js';
import { memo, useRef, useState } from 'react';

import { isImeComposing } from '../composer/ime-guard.js';
import { useT } from '../app/app-context.js';
import { useSession } from '../store/hooks.js';
import { badgeOf } from '../store/status.js';
import { MoreIcon, PinIcon } from './icons.js';
import { MenuButton, MenuPopup, useMenu, type MenuItem } from './Menu.js';
import { SessionTitleInput } from './SessionTitleInput.js';
import { StatusBadge } from './StatusBadge.js';
import { useTitleChanges } from './title-change.js';
import { useUi } from './ui.js';

/** The title the sidebar shows for a session. */
export function sessionTitle(title: string | undefined, fallback: string): string {
  const line = title?.split('\n')[0]?.trim() ?? '';
  return line.length > 0 ? line : fallback;
}

function report(error: unknown): void {
  console.error('[sidebar] session action failed', error);
}

export const SessionRow = memo(function SessionRow({ id }: { readonly id: string }) {
  const t = useT();
  const ui = useUi();
  const session = useSession(id);
  const steps = useHumanSteps(id);
  const menu = useMenu();
  const titleButton = useRef<HTMLButtonElement>(null);
  const [renaming, setRenaming] = useState(false);
  if (session === undefined) {
    return null;
  }
  const title = sessionTitle(session.title, t('session.untitled'));
  const changes = useTitleChanges(title);
  const selected = ui.view.kind === 'session' && ui.view.id === id;
  const items: MenuItem[] = [
    {
      id: 'rename',
      label: t('session.rename'),
      run: () => {
        setRenaming(true);
      },
    },
    {
      id: session.pinned ? 'unpin' : 'pin',
      label: t(session.pinned ? 'session.unpin' : 'session.pin'),
      run: () => {
        window.piarc.setSessionPinned(id, !session.pinned).catch(report);
      },
    },
    {
      id: 'open-window',
      label: t('session.openWindow'),
      run: () => {
        window.piarc.openSessionWindow(id).catch(report);
      },
    },
    {
      id: session.archived ? 'unarchive' : 'archive',
      label: t(session.archived ? 'session.unarchive' : 'session.archive'),
      run: () => {
        // A worktree with changes is asked about first (T35); cancelling keeps the session.
        window.piarc.setSessionArchived(id, !session.archived).then((done) => {
          if (done && !session.archived && selected) {
            ui.show({ kind: 'home', workspace: session.workspace });
          }
        }, report);
      },
    },
    {
      id: 'delete',
      label: t('session.delete'),
      danger: true,
      run: () => {
        window.piarc.deleteSession(id, title).then((deleted) => {
          if (deleted && selected) {
            ui.show({ kind: 'home', workspace: session.workspace });
          }
        }, report);
      },
    },
  ];
  return (
    <li
      className={`session-row${selected ? ' is-selected' : ''}${session.archived ? ' is-archived' : ''}`}
      data-testid="session-row"
      data-session-id={id}
      data-badge={badgeOf(session)}
      aria-current={selected ? 'page' : undefined}
      onContextMenu={(event) => {
        if (renaming) return;
        event.preventDefault();
        titleButton.current?.focus();
        menu.openAt(event.clientX, event.clientY);
      }}
    >
      <StatusBadge state={badgeOf(session)} />
      {renaming ? (
        <SessionTitleInput
          id={id}
          title={session.title}
          trigger={titleButton}
          onClose={() => {
            setRenaming(false);
          }}
        />
      ) : (
        <button
          type="button"
          className="session-title"
          ref={titleButton}
          title={title}
          aria-current={selected ? 'page' : undefined}
          onKeyDown={(event) => {
            if (isImeComposing(event.nativeEvent)) return;
            if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
              event.preventDefault();
              const rect = event.currentTarget.getBoundingClientRect();
              menu.openAt(rect.left, rect.bottom);
            }
          }}
          data-testid="session-title"
          onClick={() => {
            ui.show({ kind: 'session', id });
          }}
        >
          <span key={changes} className={changes > 0 ? 'truncate title-in' : 'truncate'}>
            {title}
          </span>
          {session.pinned && (
            <span className="pin-mark" title={t('session.pinned')} data-testid="pin-mark">
              <PinIcon label={t('session.pinned')} />
            </span>
          )}
          {session.archived && <span className="tag">{t('session.archived')}</span>}
        </button>
      )}
      {steps.map((step) => (
        <button
          type="button"
          key={step.space}
          className="tag"
          data-testid="browser-human-step"
          title={t('browser.agent.pending', {
            name: revealBidi(step.name),
            reason: revealBidi(step.reason),
          })}
          aria-label={
            t('browser.agent.openRequest') +
            ' · ' +
            t('browser.agent.pending', {
              name: revealBidi(step.name),
              reason: revealBidi(step.reason),
            })
          }
          onClick={() => {
            ui.show({ kind: 'session', id });
            requestAnimationFrame(() => {
              showPanel('preview');
            });
            window.piarc.browser(id, { op: 'selectTab', tab: step.tab }).catch(report);
          }}
        >
          {t('browser.agent.openRequest')}
        </button>
      ))}
      <MenuButton label={t('session.actions', { title })} items={items} testId="session-actions">
        <MoreIcon />
      </MenuButton>
      {menu.open !== null && (
        <MenuPopup
          items={items}
          at={menu.open}
          onClose={menu.close}
          label={t('session.actions', { title })}
        />
      )}
    </li>
  );
});
