// The composer's ProseMirror schema: paragraphs of text, mention chips and snippet chips (text
// the user attached, such as a terminal selection, T34). A chip keeps three things apart
// (architecture section 8.2): its data (the node's attributes), what the user sees (the chip:
// `@label`, or the snippet's label), and what is sent (`@path`, or the snippet's text in a
// fenced block; see serialize.ts).
import { Schema, type DOMOutputSpec, type Node } from 'prosemirror-model';

import { appIcon } from './app-icons.js';

/** The data a snippet chip stores (T34: text selected in a terminal). */
export interface SnippetData {
  /** What the chip shows. */
  readonly label: string;
  /** Where the text came from, written above it in the message (`Terminal zsh`). */
  readonly source: string;
  /** The text itself. */
  readonly text: string;
  /** Offsets in the immutable snapshot. A manual terminal selection starts at output zero. */
  readonly terminal?: {
    readonly directoryTo: number;
    readonly commandFrom: number;
    readonly outputFrom: number;
  };
}

/** The data a command chip stores: a slash command or skill the user picked (ADR-0080). */
export interface CommandData {
  readonly name: string;
  readonly plugin?: string;
  readonly source: string;
  /** `command`, `skill`, ... as Core lists it. */
  readonly kind: string;
  /** Shown as the chip's tooltip. */
  readonly description: string;
}

/** The data a mention stores. */
export interface FileMention {
  readonly kind?: 'file';
  /** Stable id of the candidate (for example the file's workspace-relative path). */
  readonly id: string;
  /** What the chip shows after the `@`. */
  readonly label: string;
  /** Workspace-relative path; what the sent text carries. */
  readonly path: string;
}

export interface ResourceMention {
  readonly kind: 'resource';
  readonly id: string;
  readonly label: string;
  readonly environment: string;
  readonly resourceType: string;
}
export interface ApplicationMention {
  readonly kind: 'application';
  readonly id: string;
  readonly label: string;
  readonly icon?: string;
}
export type MentionData = FileMention | ResourceMention | ApplicationMention;

export function applicationMentionOf(node: Node): ApplicationMention {
  const { id, label } = node.attrs;
  if (typeof id !== 'string' || typeof label !== 'string')
    throw new TypeError('Invalid application mention');
  return { kind: 'application', id, label };
}

export function resourceMentionOf(node: Node): ResourceMention {
  const { id, label, environment, resourceType } = node.attrs;
  if (
    typeof id !== 'string' ||
    typeof label !== 'string' ||
    typeof environment !== 'string' ||
    typeof resourceType !== 'string'
  )
    throw new TypeError('Invalid resource mention');
  return { kind: 'resource', id, label, environment, resourceType };
}
export const composerSchema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: {
      content: 'inline*',
      group: 'block',
      parseDOM: [{ tag: 'p' }],
      toDOM: () => ['p', 0],
    },
    text: { group: 'inline' },
    applicationMention: {
      inline: true,
      group: 'inline',
      atom: true,
      selectable: false,
      attrs: { id: { validate: 'string' }, label: { validate: 'string' } },
      toDOM(node) {
        const app = applicationMentionOf(node);
        const attrs = { class: 'mention-chip reference-chip', 'data-application-mention': app.id };
        const icon = appIcon(app.id);
        // With the app's own icon the name needs no `@`; the model still reads `@name`.
        return icon
          ? [
              'span',
              attrs,
              ['img', { class: 'reference-chip-icon', src: icon, alt: '', draggable: 'false' }],
              app.label,
            ]
          : ['span', attrs, '@' + app.label];
      },
    },
    resourceMention: {
      inline: true,
      group: 'inline',
      atom: true,
      selectable: false,
      attrs: {
        id: { validate: 'string' },
        label: { validate: 'string' },
        environment: { validate: 'string' },
        resourceType: { validate: 'string' },
      },
      toDOM: (node) => [
        'span',
        {
          class: 'mention-chip reference-chip',
          'data-resource-mention': resourceMentionOf(node).id,
          contenteditable: 'false',
        },
        '@' + resourceMentionOf(node).label,
      ],
    },
    mention: {
      inline: true,
      group: 'inline',
      atom: true,
      selectable: false,
      attrs: {
        id: { validate: 'string' },
        label: { validate: 'string' },
        path: { validate: 'string' },
      },
      toDOM: (node) => [
        'span',
        {
          class: 'mention-chip',
          'data-piarc-mention': mentionOf(node).id,
          title: mentionOf(node).path,
          contenteditable: 'false',
        },
        `@${mentionOf(node).label}`,
      ],
    },
    // A picked command or skill: its name in the accent ink after a quiet slash, its description
    // as the tooltip. Submission retains the selected name, source and original text range.
    command: {
      inline: true,
      group: 'inline',
      atom: true,
      selectable: false,
      attrs: {
        name: { validate: 'string' },
        plugin: { default: null, validate: 'string|null' },
        source: { validate: 'string' },
        kind: { validate: 'string' },
        description: { validate: 'string', default: '' },
      },
      leafText: (node) => `/${commandOf(node).name}`,
      toDOM: (node) => {
        const command = commandOf(node);
        return [
          'span',
          {
            class: 'command-chip',
            'data-piarc-command': command.name,
            'data-kind': command.kind,
            ...(command.description === '' ? {} : { 'data-tooltip': command.description }),
            contenteditable: 'false',
          },
          ['span', { class: 'command-chip-slash', 'aria-hidden': 'true' }, '/'],
          command.name,
        ];
      },
    },
    snippet: {
      inline: true,
      group: 'inline',
      atom: true,
      selectable: false,
      attrs: {
        label: { validate: 'string' },
        source: { validate: 'string' },
        text: { validate: 'string' },
        terminal: { default: null },
      },
      toDOM: (node) => snippetDOM(snippetOf(node)),
    },
  },
});

/** The data of a snippet node. */
export function snippetOf(node: Node): SnippetData {
  const { label, source, text } = node.attrs;
  if (typeof label !== 'string' || typeof source !== 'string' || typeof text !== 'string') {
    throw new TypeError('A snippet node lost its attributes');
  }
  const terminal: unknown = node.attrs.terminal;
  if (terminal == null) return { label, source, text };
  if (
    typeof terminal !== 'object' ||
    !('directoryTo' in terminal) ||
    !('commandFrom' in terminal) ||
    !('outputFrom' in terminal) ||
    typeof terminal.directoryTo !== 'number' ||
    typeof terminal.commandFrom !== 'number' ||
    typeof terminal.outputFrom !== 'number' ||
    !Number.isInteger(terminal.commandFrom) ||
    !Number.isInteger(terminal.outputFrom) ||
    !Number.isInteger(terminal.directoryTo) ||
    terminal.directoryTo < 0 ||
    terminal.directoryTo > terminal.commandFrom ||
    terminal.commandFrom > terminal.outputFrom ||
    terminal.outputFrom > text.length
  )
    throw new TypeError('Invalid terminal snippet offsets');
  return {
    label,
    source,
    text,
    terminal: {
      directoryTo: terminal.directoryTo,
      commandFrom: terminal.commandFrom,
      outputFrom: terminal.outputFrom,
    },
  };
}

/** The data of a command node. */
export function commandOf(node: Node): CommandData {
  const { name, kind, description, source } = node.attrs;
  if (
    typeof source !== 'string' ||
    typeof name !== 'string' ||
    typeof kind !== 'string' ||
    typeof description !== 'string'
  ) {
    throw new TypeError('A command node lost its attributes');
  }
  return {
    name,
    kind,
    description,
    source,
    ...(typeof node.attrs.plugin === 'string' ? { plugin: node.attrs.plugin } : {}),
  };
}

/** The data of a mention node. */
export function mentionOf(node: Node): FileMention {
  const { id, label, path } = node.attrs;
  if (typeof id !== 'string' || typeof label !== 'string' || typeof path !== 'string') {
    throw new TypeError('A mention node lost its attributes');
  }
  return { id, label, path };
}

/** The editor supplies a localized remove action; clipboard serialization stays a single atom. */
export function snippetDOM(data: SnippetData, removeLabel?: string): DOMOutputSpec {
  const attrs = {
    'data-piarc-snippet': data.source,
    title: data.text.slice(0, 2000),
    contenteditable: 'false',
  };
  if (!data.terminal || removeLabel === undefined) {
    return [
      'button',
      { ...attrs, type: 'button', 'aria-haspopup': 'dialog', class: 'mention-chip snippet-chip' },
      data.label,
    ];
  }
  const svg = 'http://www.w3.org/2000/svg svg';
  const stroke = {
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.4,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  };
  return [
    'span',
    { ...attrs, class: 'snippet-chip terminal-snippet' },
    [
      'button',
      { type: 'button', class: 'terminal-snippet-remove', 'aria-label': removeLabel, title: '' },
      [
        svg,
        { ...stroke, class: 'snippet-terminal-mark' },
        ['rect', { x: 1.5, y: 2.5, width: 13, height: 11, rx: 2 }],
        ['path', { d: 'm4 6 2 2-2 2m4 0h3' }],
      ],
      [svg, { ...stroke, class: 'snippet-remove-mark' }, ['path', { d: 'm4 4 8 8m0-8-8 8' }]],
    ],
    [
      'button',
      { type: 'button', class: 'terminal-snippet-open', 'aria-haspopup': 'dialog', title: '' },
      data.label,
    ],
  ];
}
