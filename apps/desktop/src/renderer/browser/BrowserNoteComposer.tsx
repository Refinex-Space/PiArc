// Compact editor shared by page selections, annotations and screenshot regions.
import type { ReactNode, Ref } from 'react';

import { BROWSER_CONTEXT_LIMITS } from '../../shared/browser.js';
import { useT } from '../app/app-context.js';
import { IconButton } from '../app/IconButton.js';
import { isImeComposing } from '../composer/ime-guard.js';
import { SendIcon } from '../shell/icons.js';

export function BrowserNoteComposer({
  inputRef,
  label,
  inputTestId,
  value,
  onChange,
  onEnter,
  submitLabel,
  submitTestId,
  onSubmit,
  busy = false,
  children,
}: {
  readonly inputRef: Ref<HTMLTextAreaElement>;
  readonly label: string;
  readonly inputTestId: string;
  readonly value: string;
  readonly onChange: (text: string) => void;
  readonly onEnter?: () => void;
  readonly submitLabel: string;
  readonly submitTestId: string;
  readonly onSubmit: () => void;
  readonly busy?: boolean;
  readonly children: ReactNode;
}) {
  const t = useT();
  return (
    <div className="browser-note-composer">
      <textarea
        ref={inputRef}
        aria-label={label}
        data-testid={inputTestId}
        data-focus-proxy=""
        rows={2}
        maxLength={BROWSER_CONTEXT_LIMITS.comment}
        placeholder={t('browser.picks.askPlaceholder')}
        value={value}
        onChange={(event) => {
          onChange(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event.nativeEvent)) return;
          event.preventDefault();
          if (!busy) (onEnter ?? onSubmit)();
        }}
      />
      <div className="browser-note-toolbar">
        {children}
        <IconButton
          className="browser-note-send"
          size="sm"
          label={submitLabel}
          data-testid={submitTestId}
          disabled={busy}
          onClick={onSubmit}
        >
          <SendIcon />
        </IconButton>
      </div>
    </div>
  );
}
