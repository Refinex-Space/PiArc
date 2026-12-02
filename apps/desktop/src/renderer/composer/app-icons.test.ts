import { describe, expect, it } from 'vitest';

import { appIcon, rememberAppIcon } from './app-icons.js';
import { composerSchema } from './schema.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('app icons seen in catalog searches', () => {
  it('keeps the PNG data URL the main process gave for an app id', () => {
    rememberAppIcon('calc', PNG);
    expect(appIcon('calc')).toBe(PNG);
    expect(appIcon('never-seen')).toBeUndefined();
  });

  it('ignores anything that is not a PNG data URL', () => {
    rememberAppIcon('remote', 'https://example.com/icon.png');
    rememberAppIcon('svg', 'data:image/svg+xml;base64,PHN2Zz4=');
    expect(appIcon('remote')).toBeUndefined();
    expect(appIcon('svg')).toBeUndefined();
  });

  it('forgets the oldest icons beyond its limit', () => {
    for (let i = 0; i < 300; i += 1) rememberAppIcon(`app-${String(i)}`, PNG);
    expect(appIcon('app-0')).toBeUndefined();
    expect(appIcon('app-299')).toBe(PNG);
  });

  // The chip in the composer shows the app's icon and name; the text sent to the model is
  // still `@name` (serialize.ts), so the icon never enters the protocol.
  it('draws a chip with the known icon and the plain name', () => {
    rememberAppIcon('chip-app', PNG);
    const node = composerSchema.nodes.applicationMention.create({
      id: 'chip-app',
      label: 'Calculator',
    });
    const spec = composerSchema.nodes.applicationMention.spec.toDOM?.(node);
    expect(JSON.stringify(spec)).toContain(PNG);
    expect(JSON.stringify(spec)).toContain('"Calculator"');
    const plain = composerSchema.nodes.applicationMention.create({ id: 'other', label: 'Notes' });
    expect(JSON.stringify(composerSchema.nodes.applicationMention.spec.toDOM?.(plain))).toContain(
      '"@Notes"',
    );
  });
});
