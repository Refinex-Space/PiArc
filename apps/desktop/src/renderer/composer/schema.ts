// The composer's ProseMirror schema: paragraphs of text, mention chips and snippet chips (text
// the user attached, such as a terminal selection, T34). A chip keeps three things apart
// (architecture section 8.2): its data (the node's attributes), what the user sees (the chip:
// `@label`, or the snippet's label), and what is sent (`@path`, or the snippet's text in a
// fenced block; see serialize.ts).
import { Schema, type Node } from 'prosemirror-model';

import { appIcon } from './app-icons.js';

/** The data a snippet chip stores (T34: text selected in a terminal). */
export interface SnippetData {
  /** What the chip shows. */
  readonly label: string;
  /** Where the text came from, written above it in the message (`Terminal zsh`). */
  readonly source: string;
  /** The text itself. */
  readonly text: string;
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
      },
      toDOM: (node) => [
        'span',
        {
          class: 'mention-chip snippet-chip',
          'data-piarc-snippet': snippetOf(node).source,
          title: snippetOf(node).text.slice(0, 2000),
          contenteditable: 'false',
        },
        snippetOf(node).label,
      ],
    },
  },
});

/** The data of a snippet node. */
export function snippetOf(node: Node): SnippetData {
  const { label, source, text } = node.attrs;
  if (typeof label !== 'string' || typeof source !== 'string' || typeof text !== 'string') {
    throw new TypeError('A snippet node lost its attributes');
  }
  return { label, source, text };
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
