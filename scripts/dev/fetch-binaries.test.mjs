// A cached GitHub release redirect can expire before the asset runner uses it (HTTP 618).
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { downloadVerified } from './fetch-binaries.mjs';

afterEach(() => vi.unstubAllGlobals());

it('refreshes an expired release redirect once and verifies the locked bytes', async () => {
  const url = 'https://github.com/example/fixture/releases/download/v1/asset.bin';
  const bytes = 'fixture';
  const asset = {
    url,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const download = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, status: 618, body: null })
    .mockResolvedValueOnce(new Response(bytes));
  vi.stubGlobal('fetch', download);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'piarc-download-'));
  try {
    const file = await downloadVerified(asset, dir, 'lock.json');
    expect(await readFile(file, 'utf8')).toBe(bytes);
    expect(download).toHaveBeenCalledTimes(2);
    const first = new URL(url);
    const retry = new URL(String(download.mock.calls[1]?.[0]));
    expect(retry.origin + retry.pathname).toBe(first.origin + first.pathname);
    expect(retry.search).not.toBe(first.search);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
