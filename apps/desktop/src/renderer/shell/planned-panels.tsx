import { lazy, Suspense } from 'react';
import '../browser/panels.js';
import { registerPanel } from './registry.js';

const FilesPanel = lazy(async () => ({
  default: (await import('../files/FilesPanel.js')).FilesPanel,
}));

registerPanel({
  id: 'files',
  area: 'tool',
  title: 'tiles.files',
  order: 75,
  when: ({ sessionId }) => sessionId !== undefined,
  render: ({ sessionId }) =>
    sessionId ? (
      <Suspense fallback={null}>
        <FilesPanel id={sessionId} />
      </Suspense>
    ) : null,
});
