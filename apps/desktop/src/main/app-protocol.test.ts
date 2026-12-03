import { expect, it, vi } from 'vitest';
import { APP_SCHEME_REGISTRATION } from './app-protocol.js';

vi.mock('electron', () => ({ protocol: {} }));

it('allows Chromium to cache compiled workbench modules on the trusted app scheme', () => {
  expect(APP_SCHEME_REGISTRATION).toEqual({
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true },
  });
});
