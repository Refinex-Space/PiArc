import { useEffect, useState } from 'react';
import type { AutomationResources as Selection } from '@piarc/protocol';
import { useT } from '../app/app-context.js';
import { Button } from '../app/Button.js';
import { object, request } from './api.js';
export function ResourceFields({
  workspace,
  selection,
  onChange,
}: {
  workspace: string;
  selection: Selection;
  onChange: (v: Selection) => void;
}) {
  const t = useT();
  const [skills, setSkills] = useState<string[]>([]),
    [servers, setServers] = useState<string[]>([]),
    [server, setServer] = useState(''),
    [tool, setTool] = useState(''),
    [error, fail] = useState('');
  useEffect(() => {
    let valid = true;
    if (workspace)
      void request({ action: 'resources', workspace })
        .then((v) => {
          if (!valid) return;
          if (!object(v) || !Array.isArray(v.skills) || !Array.isArray(v.mcp))
            throw Error('Invalid resource catalog');
          setSkills(v.skills.filter((x): x is string => typeof x === 'string'));
          setServers(v.mcp.filter((x): x is string => typeof x === 'string'));
          fail('');
        })
        .catch((e: unknown) => {
          if (valid) fail(String(e));
        });
    return () => {
      valid = false;
    };
  }, [workspace]);
  const names = selection.skills ?? [],
    mcp = selection.mcp ?? [];
  return (
    <>
      <label>
        {t('automation.resourceSkills')}
        <select
          value=""
          disabled={!skills.length}
          onChange={(e) => {
            if (e.target.value) onChange({ ...selection, skills: [...names, e.target.value] });
          }}
        >
          <option value="">{t('automation.chooseSkill')}</option>
          {skills
            .filter((s) => !names.includes(s))
            .map((s) => (
              <option key={s}>{s}</option>
            ))}
        </select>
      </label>
      {!!names.length && (
        <div className="automation-week">
          {names.map((s) => (
            <Button
              key={s}
              size="small"
              aria-label={t('automation.remove', { name: s })}
              onClick={() => {
                onChange({ ...selection, skills: names.filter((x) => x !== s) });
              }}
            >
              {s} ×
            </Button>
          ))}
        </div>
      )}
      <label>
        {t('automation.resourceMcp')}
        <select
          value={server}
          onChange={(e) => {
            setServer(e.target.value);
          }}
          disabled={!servers.length}
        >
          <option value="">{t('automation.chooseServer')}</option>
          {servers.map((n) => (
            <option key={n}>{n}</option>
          ))}
        </select>
      </label>
      {server && (
        <label>
          {t('automation.toolName')}
          <input
            value={tool}
            onChange={(e) => {
              setTool(e.target.value);
            }}
          />
          <Button
            size="small"
            disabled={
              !/^[A-Za-z0-9_-]{1,64}$/u.test(tool) ||
              mcp.some((x) => x.server === server && x.tool === tool)
            }
            onClick={() => {
              onChange({ ...selection, mcp: [...mcp, { server, tool }] });
              setTool('');
            }}
          >
            {t('automation.add')}
          </Button>
          <small>{t('automation.resourceHint')}</small>
        </label>
      )}
      {mcp.map((m) => (
        <Button
          key={m.server + '/' + m.tool}
          size="small"
          aria-label={t('automation.remove', { name: m.server + '/' + m.tool })}
          onClick={() => {
            onChange({ ...selection, mcp: mcp.filter((x) => x !== m) });
          }}
        >
          {m.server}/{m.tool} ×
        </Button>
      ))}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
