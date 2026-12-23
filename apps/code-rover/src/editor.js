import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { bracketMatching, HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { python } from '@codemirror/lang-python';

const colours = HighlightStyle.define([
  { tag: tags.comment, color: 'var(--nd-color-text-muted)', fontStyle: 'italic' },
  { tag: [tags.keyword, tags.controlKeyword], color: 'var(--nd-color-strand-rev)', fontWeight: '600' },
  { tag: tags.number, color: 'var(--nd-color-base-g)' },
  { tag: tags.string, color: 'var(--nd-color-base-a)' },
  { tag: [tags.function(tags.variableName), tags.operator], color: 'var(--nd-color-strand-fwd)' },
]);
const theme = EditorView.theme({
  '&': { fontSize: '1rem', background: 'var(--nd-color-surface)', color: 'var(--nd-color-text)' },
  '&.cm-focused': { outline: '2px solid var(--nd-color-primary)', outlineOffset: '-2px' },
  '.cm-scroller': { fontFamily: 'Consolas, monospace', lineHeight: '1.6', minHeight: '8rem' },
  '.cm-content': { padding: 'var(--nd-space-md) 0', caretColor: 'var(--nd-color-text)' },
  '.cm-line': { padding: '0 var(--nd-space-sm)' },
  '.cm-gutters': { background: 'var(--nd-color-surface)', color: 'var(--nd-color-text-muted)', border: 'none' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 var(--nd-space-sm)' },
});

export function createEditor(parent, run, change) {
  const extensions = [
    history(), python(), lineNumbers(), bracketMatching(), indentUnit.of('    '),
    theme, syntaxHighlighting(colours), EditorView.lineWrapping,
    EditorView.contentAttributes.of({ 'aria-label': 'Python cell', spellcheck: 'false', autocapitalize: 'off' }),
    keymap.of([
      { key: 'Shift-Enter', run: () => { run(); return true; } },
      ...defaultKeymap, ...historyKeymap,
    ]),
    EditorView.updateListener.of(update => {
      if (update.docChanged) change(update.state.doc.toString());
    }),
  ];
  const state = doc => EditorState.create({ doc, extensions });
  const view = new EditorView({ parent, state: state('') });
  return {
    read: () => view.state.doc.toString(),
    destroy: () => view.destroy(),
    // A new mission gets a separate undo history. A reset remains undoable.
    open: code => view.setState(state(code)),
    reset: code => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: code } });
      view.focus();
    },
  };
}

// A program to read: the same colours, no editing.
export function showCode(parent, code) {
  const extensions = [
    python(), syntaxHighlighting(colours), EditorView.lineWrapping,
    EditorState.readOnly.of(true), EditorView.editable.of(false),
    EditorView.contentAttributes.of({ 'aria-label': 'Python example' }),
    EditorView.theme({
      '&': { color: 'var(--nd-color-text)' },
      '.cm-scroller': { fontFamily: 'Consolas, monospace', lineHeight: '1.6' },
      '.cm-content': { padding: 'var(--nd-space-sm) 0' },
      '.cm-line': { padding: '0 var(--nd-space-md)' },
    }),
  ];
  const state = doc => EditorState.create({ doc, extensions });
  const view = new EditorView({ parent, state: state(code) });
  return {
    set: next => {
      if (next !== view.state.doc.toString()) view.setState(state(next));
    },
    destroy: () => view.destroy(),
  };
}
