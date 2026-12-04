import { IntlMessageFormat } from 'intl-messageformat';
import { describe, expect, it, vi } from 'vitest';

import { en } from './en.js';
import { LOCALES, Translator, isMessageId, resolveLocale } from './index.js';
import { zhCN } from './zh-CN.js';

describe('i18n', () => {
  it('reads literal menu labels without compiling ICU patterns during window startup', () => {
    const original = IntlMessageFormat.__parse;
    if (original === undefined) throw new Error('ICU parser unavailable');
    const parse = vi.fn(original);
    IntlMessageFormat.__parse = parse;
    try {
      expect(new Translator('en').t('menu.file')).toBe(en['menu.file']);
      expect(new Translator('zh-CN').t('menu.file')).toBe(zhCN['menu.file']);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      IntlMessageFormat.__parse = original;
    }
  });

  it('formats placeholders and plurals in both locales', () => {
    const english = new Translator('en');
    expect(english.t('workspace.count', { count: 1 })).toBe('1 session');
    expect(english.t('workspace.count', { count: 3 })).toBe('3 sessions');
    expect(english.t('dialog.delete.message', { title: 'Plan' })).toBe('Delete “Plan”?');
    const chinese = new Translator('zh-CN');
    expect(chinese.t('workspace.count', { count: 3 })).toBe('3 个会话');
    expect(chinese.t('command.session.new')).toBe('新建会话');
  });

  it('formats a single priced goal request without an empty unknown-price counter', () => {
    const english = new Translator('en');
    expect(english.t('goal.spend', { count: 1, cost: '$0.10', unknown: 0 })).toBe(
      '1 request · Estimated $0.10',
    );
  });

  it('returns the same text as ICU for every catalog entry with a literal result', () => {
    const literalType = new IntlMessageFormat('Literal text', 'en').getAst()[0]?.type;
    expect(literalType).toBeDefined();
    for (const locale of LOCALES) {
      const translator = new Translator(locale);
      const catalog = locale === 'en' ? en : zhCN;
      for (const [id, message] of Object.entries(catalog)) {
        const formatter = new IntlMessageFormat(message, locale);
        if (
          isMessageId(id) &&
          formatter.getAst().every((element) => element.type === literalType)
        ) {
          expect(translator.t(id), id).toBe(formatter.format());
        }
      }
    }
  });

  it('every catalog has every message and every message parses', () => {
    expect(Object.keys(zhCN).sort()).toEqual(Object.keys(en).sort());
    for (const locale of LOCALES) {
      const translator = new Translator(locale);
      for (const id of Object.keys(en)) {
        if (!isMessageId(id)) {
          throw new Error(id);
        }
        // Every placeholder gets a value, so a malformed message or a missing one fails here.
        expect(() =>
          translator.t(id, {
            reserved: 12,
            title: 't',
            plan: '# Plan\n\n1. Run the tests',
            summary: 'npm test',
            cost: '$1.00',
            n: 1,
            current: 1,
            lines: 2,
            id: 'provider',
            model: 'chat',
            models: 'a, b',
            name: 'n',
            account: 'a@example.com',
            ms: '412',
            query: 'q',
            count: 2,
            reason: 'r',
            message: 'm',
            files: 'f',
            decision: 'd',
            command: 'c',
            key: 'k',
            modifiers: 'm',
            size: '5 KiB',
            bytes: 21,
            platform: 'darwin-arm64',
            archive: 'tar.gz',
            pages: 3,
            path: 'sample.txt',
            seconds: 5,
            done: 1,
            total: 3,
            minutes: 1,
            hours: 0,
            value: 'v',
            kinds: 'memory',
            reliability: 'low',
            target: 'sample.txt',
            added: 1,
            removed: 2,
            cwd: '/workspace',
            elapsed: '5 s',
            sessions: 2,
            tasks: 1,
            running: 2,
            awaiting: 1,
            branch: 'main',
            workspace: '/w',
            code: 0,
            signal: 15,
            before: 2_000,
            after: 100,
            tool: 'Read',
            mode: 'Manual',
            attempt: 1,
            max: 3,
            profile: 'Default',
            site: 'example.test',
            tab: 'tab-1',
            time: 'today',
            min: 10,
            queue: 'Mod+Enter',
            rule: 'Edit(src/**)',
            task: 'T25',
            line: 3,
            column: 25,
            action: 'Bold',
            url: 'https://example.com/',
            hosts: 'cdn.example.net',
            active: 1,
            matches: 3,
            origin: 'https://example.com',
            space: '2',
            expected: 'Saved',
            actual: 'Pending',
            width: 390,
            errors: 1,
            permission: 'use your camera',
            realm: 'Staging',
            error: 'ERR_CERT_DATE_INVALID',
            fingerprint: 'sha256/AAAA',
            row: 2,
            rows: 5,
            columns: 2,
            col: 3,
            effective: 1,
            overridden: 0,
            ignored: 2,
            issues: 0,
            limit: '5 MiB',
            event: 'Stop',
            percent: 75,
            used: 75,
            remaining: 25,
            tokens: 150_000,
            window: 200_000,
            threshold: 182_904,
            index: 1,
            input: 900,
            output: 120,
            field: 'memory',
            type: 'Explore',
            depth: 3,
            concurrent: 8,
            share: 42,
            names: 'TOKEN',
            alias: 'fast',
            tier: 'fast',
            context: '200,000',
            efforts: 'low / high',
            tools: 'Read, Grep',
            transport: 'SSE',
            source: '/w/.mcp.json',
            host: 'example.com',
            by: '/w/.piarc/settings.json',
            hint: '[issue]',
            paths: 'src/**/*.rs',
            list: 'mods, bin',
            commit: 'abc1234',
            integrity: 'sha512-AAAA',
            version: '1.0.0',
            from: 'abc1234',
            to: 'def5678',
            side: 'new version',
            start: 11,
            end: 12,
            text: 'Fix the parser',
            kind: 'Run command?',
            status: 'Done',
            date: '2026-11-22',
            location: '/Library/Application Support/PiArc/managed-settings.json',
            panel: 'Terminal',
            port: 5173,
            number: 1,
            position: 2,
            detail: 'the Agent Host stopped',
            // The Git tool (ADR-0084, ADR-0085).
            remote: 'origin',
            remoteOid: 'abc1234',
            localOid: 'def5678',
            ahead: 2,
            behind: 1,
            base: 'main',
            upstream: 'origin/main',
            onto: 'main',
            step: 1,
            scope: 'All changes',
            short: 'abc1234',
            subject: 'feat: add login',
            stash: 'stash@{0}',
            group: 'Changes',
            pattern: 'release/*',
            language: 'English',
            leaving: 2,
            label: 'Before',
            yours: 'main',
            theirs: 'topic',
            pushed: 1,
            oid: 'abc1234',
            // G5: pull requests and reviews (ADR-0085, ADR-0087).
            repo: 'octo/app',
            method: 'Squash and merge',
            passed: 3,
            failed: 1,
            pending: 2,
            // Voice dictation (ADR-0094).
            disk: '1,066 MB',
            term: 'PiArc',
            // The Pi package market (ADR-0102).
            when: '2 hours ago',
            // In-app updates (ADR-0111).
            arch: 'arm64',
            received: '12 MB',
            oldKind: 'development',
            state: 'enabled',
            tables: 'orders',
            writes: 'off',
            database: 'test',
            user: 'reader',
            access: 'off',
            description: 'Read-only reporting',
            family: 'Purple',
            hex: '#5f3dc4',
            outcome: 'Failed',
            skipped: 0,
            requested: 1,
            rate: '50%',
            page: 1,
            provider: 'test-provider',
            revision: 1,
            turns: 2,
            credits: 1,
            accounts: 1,
            connection: 'Primary',
            amount: 1,
            quota: 2,
            unknown: 0,
            cancelled: 0,
          }),
        ).not.toThrow();
      }
    }
  });

  it('resolves the system language', () => {
    expect(resolveLocale('system', ['zh-Hans-CN', 'en-US'])).toBe('zh-CN');
    expect(resolveLocale('system', ['en-GB'])).toBe('en');
    expect(resolveLocale('system', ['fr-FR'])).toBe('en');
    expect(resolveLocale('en', ['zh-CN'])).toBe('en');
  });
});
