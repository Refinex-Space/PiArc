// The suggestion is a widget. No document step exists until the editor accepts it.
import { closeHistory } from 'prosemirror-history';
import { Plugin, PluginKey, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView } from 'prosemirror-view';
import { isImeComposing } from './ime-guard.js';

export interface ComposerPrediction {
  readonly text: string;
  readonly hint: string;
  readonly valid: () => boolean;
  readonly finish: (action: 'accepted' | 'dismissed') => void;
}
const key = new PluginKey<ComposerPrediction | null>('promptPrediction');

export function emptyForPrediction(state: EditorState): boolean {
  return (
    state.doc.content.size === 2 &&
    state.doc.firstChild?.content.size === 0 &&
    state.selection.empty &&
    state.selection.from === 1
  );
}

export function showPrediction(view: EditorView, value: ComposerPrediction | null): void {
  if (view.isDestroyed || key.getState(view.state) === value) return;
  view.dispatch(view.state.tr.setMeta(key, value).setMeta('addToHistory', false));
}

export function predictionPlugin(): Plugin<ComposerPrediction | null> {
  return new Plugin<ComposerPrediction | null>({
    key,
    state: {
      init: () => null,
      apply(tr, prev, _old, next) {
        if (tr.docChanged || !emptyForPrediction(next)) return null;
        const changed = tr.getMeta(key) as ComposerPrediction | null | undefined;
        return changed === undefined ? prev : changed;
      },
    },
    props: {
      decorations(state) {
        const p = key.getState(state);
        if (!p || !emptyForPrediction(state)) return null;
        return DecorationSet.create(state.doc, [
          Decoration.widget(
            1,
            () => {
              const span = document.createElement('span');
              span.className = 'composer-prediction';
              span.setAttribute('contenteditable', 'false');
              span.setAttribute('aria-hidden', 'true');
              const kbd = document.createElement('kbd');
              kbd.textContent = p.hint;
              span.append(document.createTextNode(p.text + ' '), kbd);
              return span;
            },
            { side: 1, ignoreSelection: true },
          ),
        ]);
      },
      handleKeyDown(view, event) {
        const p = key.getState(view.state);
        if (
          !p ||
          !emptyForPrediction(view.state) ||
          isImeComposing(event, view.composing) ||
          event.shiftKey ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          !p.valid()
        )
          return false;
        if (event.key === 'Escape') {
          p.finish('dismissed');
          return true;
        }
        if (event.key !== 'Tab' || event.repeat) return false;
        const tr = closeHistory(view.state.tr).insertText(p.text).setMeta(key, null);
        p.finish('accepted');
        view.dispatch(tr);
        view.dispatch(closeHistory(view.state.tr));
        return true;
      },
    },
  });
}
