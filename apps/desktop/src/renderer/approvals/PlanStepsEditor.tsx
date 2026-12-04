// Editing stays local to this window and the exact ledger request, including across virtualization.
import { useLayoutEffect, useRef } from 'react';
import { isImeComposing } from '../composer/ime-guard.js';
import { useT } from '../app/app-context.js';
import { BlockedGlyph, CloseIcon, PlusIcon, ChevronDownIcon } from '../shell/icons.js';
import type { StepDraft } from './plan-steps.js';

export function PlanStepsEditor({
  steps,
  change,
  disabled,
}: {
  readonly steps: readonly StepDraft[];
  readonly change: (steps: readonly StepDraft[]) => void;
  readonly disabled: boolean;
}) {
  const t = useT();
  const list = useRef<HTMLDivElement>(null);
  const focus = useRef<string | null>(steps[0]?.id ?? null);
  // Native undo owns text entry. At a structural edit boundary the same key restores the row
  // that was added, removed or moved, including its text and identity.
  interface Edit {
    before: readonly StepDraft[];
    after: readonly StepDraft[];
    focused: string;
  }
  const undo = useRef<Edit[]>([]);
  const redo = useRef<Edit[]>([]);
  function restructure(next: readonly StepDraft[], focused: string) {
    undo.current.push({ before: steps, after: next, focused });
    if (undo.current.length > 100) undo.current.shift();
    redo.current = [];
    change(next);
  }
  useLayoutEffect(() => {
    if (focus.current === null) return;
    const fields = Array.from(list.current?.querySelectorAll('textarea') ?? []);
    (
      fields.find((f) => f.dataset.stepId === focus.current) ??
      list.current?.querySelector<HTMLButtonElement>('[data-add-step]')
    )?.focus();
    focus.current = null;
  }, [steps]);
  function move(index: number, by: number) {
    const ordered = [...steps];
    const step = ordered.splice(index, 1)[0];
    if (!step) return;
    ordered.splice(index + by, 0, step);
    focus.current = step.id;
    restructure(ordered, step.id);
  }
  return (
    <div
      ref={list}
      className="plan-steps-editor"
      onKeyDown={(event) => {
        if (
          disabled ||
          isImeComposing(event.nativeEvent) ||
          event.altKey ||
          !(event.ctrlKey || event.metaKey)
        )
          return;
        const key = event.key.toLowerCase();
        const forward =
          (key === 'z' && event.shiftKey) || (key === 'y' && event.ctrlKey && !event.shiftKey);
        if (key !== 'z' && !forward) return;
        const from = forward ? redo.current : undo.current;
        const edit = from.at(-1);
        if (!edit) return;
        const boundary = forward ? edit.before : edit.after;
        if (
          steps.length !== boundary.length ||
          steps.some((step, i) => step.id !== boundary[i]?.id || step.text !== boundary[i].text)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        from.pop();
        (forward ? undo.current : redo.current).push(edit);
        const restored = forward ? edit.after : edit.before;
        focus.current = restored.find((s) => s.id === edit.focused)?.id ?? restored[0]?.id ?? '';
        change(restored);
      }}
    >
      <ol className="plan-steps">
        {steps.map((step, i) => (
          <li key={step.id}>
            <span className="plan-step-mark">
              <BlockedGlyph />
            </span>
            <textarea
              rows={1}
              aria-label={t('plan.step.label', { number: i + 1 })}
              data-step-id={step.id}
              value={step.text}
              disabled={disabled}
              onChange={(e) => {
                redo.current = [];
                change(steps.map((s) => (s.id === step.id ? { ...s, text: e.target.value } : s)));
              }}
            />
            <div className="plan-step-tools">
              <button
                type="button"
                disabled={disabled || i === 0}
                aria-label={t('plan.step.up', { number: i + 1 })}
                onClick={() => {
                  move(i, -1);
                }}
              >
                <span className="plan-step-up">
                  <ChevronDownIcon />
                </span>
              </button>
              <button
                type="button"
                disabled={disabled || i === steps.length - 1}
                aria-label={t('plan.step.down', { number: i + 1 })}
                onClick={() => {
                  move(i, 1);
                }}
              >
                <ChevronDownIcon />
              </button>
              <button
                type="button"
                disabled={disabled}
                aria-label={t('plan.step.remove', { number: i + 1 })}
                onClick={() => {
                  focus.current = steps[i + 1]?.id ?? steps[i - 1]?.id ?? '';
                  restructure(
                    steps.filter((s) => s.id !== step.id),
                    step.id,
                  );
                }}
              >
                <CloseIcon />
              </button>
            </div>
          </li>
        ))}
      </ol>
      <button
        type="button"
        className="plan-edit-link"
        data-add-step
        disabled={disabled}
        onClick={() => {
          const id = crypto.randomUUID();
          focus.current = id;
          restructure([...steps, { id, text: '' }], id);
        }}
      >
        <PlusIcon />
        {t('plan.step.add')}
      </button>
    </div>
  );
}
