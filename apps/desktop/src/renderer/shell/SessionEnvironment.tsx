// One source of choices for the context tray, the + menu, and resource mentions. The
// model never receives credentials or endpoints as a consequence of opening a menu.
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  choicesOf,
  type EnvironmentChoice,
  type EnvironmentChoices,
} from '../../shared/environment-selection.js';
import { useApp } from '../app/app-context.js';
import { ChoiceButton, type MenuItem } from './Menu.js';
import { LayersIcon } from './icons.js';
import type { ResourceMention } from '../composer/schema.js';

export function useSessionEnvironment({
  workspace,
  session,
  disabled,
  pending,
  onChoose,
  onError,
}: {
  readonly workspace: string | undefined;
  readonly session?: string;
  readonly disabled: boolean;
  readonly pending?: EnvironmentChoice;
  readonly onChoose?: (c: EnvironmentChoice) => void;
  readonly onError: (e: unknown) => void;
}) {
  const { t } = useApp();
  const preferred = pending ? (pending.environment ?? '') : undefined;
  const context = JSON.stringify([workspace, session, preferred]);
  const [loaded, setLoaded] = useState<{
    context: string;
    generation: number;
    data: EnvironmentChoices;
  }>();
  const [generation, refresh] = useState(0);
  const [selecting, setSelecting] = useState(false);
  const error = useRef(onError);
  error.current = onError;
  useEffect(() => {
    let active = true;
    if (workspace !== undefined && !selecting)
      window.piarc
        .environmentChoices(workspace, session, preferred)
        .then((raw) => {
          if (active) setLoaded({ context, generation, data: choicesOf(raw) });
        })
        .catch((e: unknown) => {
          if (active) {
            setLoaded(undefined);
            error.current(e);
          }
        });
    const changed = () => {
      refresh((g) => g + 1);
    };
    window.addEventListener('focus', changed);
    window.addEventListener('piarc-environment-change', changed);
    return () => {
      active = false;
      window.removeEventListener('focus', changed);
      window.removeEventListener('piarc-environment-change', changed);
    };
  }, [workspace, session, preferred, generation, context, selecting]);
  const reload = () => {
    refresh((g) => g + 1);
  };
  const data = loaded?.context === context ? loaded.data : undefined;
  const selected = pending ? pending.environment : data?.selected;
  const row = data?.choices.find((r) => r.id === selected);
  // A resource chip in the draft is valid only against the confirmed selection.
  const available = !selecting && loaded?.generation === generation ? data?.resources : undefined;
  const resources = useMemo<readonly ResourceMention[]>(
    () =>
      (available ?? [])
        .filter((r) => r.environment === selected)
        .map((r) => ({
          kind: 'resource',
          id: r.id,
          label: r.alias,
          environment: r.environment,
          resourceType: r.resourceType,
        })),
    [available, selected],
  );
  const configure: MenuItem = {
    id: 'environment-settings',
    label: t('env.title'),
    icon: <LayersIcon />,
    run: () => {
      void window.piarc.openSettings('environments').catch(onError);
    },
  };
  if (
    !workspace ||
    !data?.choices.length ||
    !data.owner ||
    !data.fingerprint ||
    data.revision === undefined
  )
    return { chip: null, menu: workspace ? configure : undefined, resources, reload };
  const label = row
    ? row.kind === 'production'
      ? row.name + ' · ' + t('env.kind.production')
      : row.name
    : t('env.none');
  const choose = (environment: string | null) => {
    if (!data.owner || !data.fingerprint || data.revision === undefined) return;
    const choice = {
      owner: data.owner,
      fingerprint: data.fingerprint,
      revision: data.revision,
      environment,
    };
    if (onChoose) {
      onChoose(choice);
      return;
    }
    if (session) {
      setSelecting(true);
      void window.piarc
        .selectEnvironment(workspace, session, choice)
        .catch(onError)
        .finally(() => {
          refresh((g) => g + 1);
          setSelecting(false);
        });
    }
  };
  const items: MenuItem[] = [
    {
      id: 'none',
      label: t('env.none'),
      selected: selected == null,
      disabled: disabled || selecting,
      run: () => {
        choose(null);
      },
    },
    ...data.choices.map((r) => ({
      id: r.id,
      label: r.name + ' · ' + t(`env.kind.${r.kind}`),
      selected: r.id === selected,
      disabled: disabled || selecting,
      run: () => {
        choose(r.id);
      },
    })),
    configure,
  ];
  const menu: MenuItem = {
    id: 'session-environment',
    label: t('env.selector'),
    hint: label,
    icon: <LayersIcon />,
    submenu: items,
    testId: 'composer-environment-menu',
  };
  const chip = (
    <ChoiceButton
      label={t('env.selector')}
      valueLabel={label}
      disabled={disabled || selecting}
      testId="session-environment"
      items={items}
    >
      <span className="truncate">{label}</span>
    </ChoiceButton>
  );
  return { chip, menu, resources, reload };
}
