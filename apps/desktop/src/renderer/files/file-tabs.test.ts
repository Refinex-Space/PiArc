import { expect, it } from 'vitest';
import {
  closeFiles,
  fileTabLabel,
  imageTabId,
  imageTabOf,
  selectFile,
  type FileTabs,
} from './file-tabs.js';
it('replaces only the temporary preview and keeps a pinned or edited file when reopening a different file', () => {
  const initial: FileTabs = { paths: [], active: null, preview: null };
  const first = selectFile(initial, 'README.md', true);
  const second = selectFile(first, 'src/first.ts', false);
  const third = selectFile(second, 'src/second.ts', false);
  expect(third.paths).toEqual(['README.md', 'src/second.ts']);
  const keep = selectFile(third, 'src/second.ts', true);
  const another = selectFile(keep, 'src/third.ts', false);
  expect(another.paths).toEqual(['README.md', 'src/second.ts', 'src/third.ts']);
  expect(closeFiles(another, ['src/third.ts'])).toEqual({ ...keep, active: 'src/second.ts' });
});

it('keeps session images distinct from project paths and preserves their display names', () => {
  const image = { key: 'a'.repeat(64) + '.jpg', name: 'Media · 25%.jpg' };
  const tab = imageTabId(image);
  expect(imageTabOf(tab)).toEqual(image);
  expect(fileTabLabel(tab)).toBe(image.name);
  expect(imageTabOf('dir/photo.jpg')).toBeUndefined();
  expect(imageTabOf('/@attachment/../secret')).toBeUndefined();
  expect(imageTabOf('/@attachment/' + image.key + '/%zz')).toBeUndefined();
});
