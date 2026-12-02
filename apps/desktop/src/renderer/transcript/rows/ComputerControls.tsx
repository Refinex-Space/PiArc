import { useEffect, useState } from 'react';
import { useT } from '../../app/app-context.js';
import { Button } from '../../app/Button.js';
import { IconButton } from '../../app/IconButton.js';
import { reason } from '../../shell/errors.js';
import { ReloadIcon } from '../../shell/icons.js';
import type { ComputerAdmin } from '../../../shared/computer.js';

function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

interface Details {
  readonly targets: string[];
  readonly state: string;
  readonly url?: string;
  readonly steps: string[];
}

function detailsOf(v: unknown): Details | null {
  if (!record(v)) return null;
  const preview = record(v.preview) ? v.preview : undefined;
  return {
    targets: Array.isArray(v.targets)
      ? v.targets.flatMap((x: unknown) => (record(x) && typeof x.name === 'string' ? [x.name] : []))
      : [],
    state: record(v.status) && typeof v.status.state === 'string' ? v.status.state : '',
    ...(preview && typeof preview.url === 'string' ? { url: preview.url } : {}),
    steps: Array.isArray(v.history)
      ? v.history
          .slice(0, 10)
          .flatMap((x: unknown) =>
            record(x) && typeof x.operation === 'string' && typeof x.status === 'string'
              ? [`${x.operation} · ${x.status}`]
              : [],
          )
      : [],
  };
}

/**
 * The desktop activity of a Computer call, inside its expanded body (computer-use addendum):
 * the target, the short-lived window preview, the recent steps, and pause, resume or take over.
 * It loads when the call is expanded, so a collapsed row never asks Core for anything.
 */
export function ComputerControls({ sessionId }: { readonly sessionId: string }) {
  const t = useT();
  const [details, setDetails] = useState<Details | null>(null);
  const [problem, setProblem] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    void window.piarc
      .computerAdmin({ op: 'detail', sessionId })
      .then((raw) => {
        const next = detailsOf(JSON.parse(raw));
        if (current && next) setDetails(next);
      })
      .catch((e: unknown) => {
        if (current) setProblem(reason(e));
      });
    return () => {
      current = false;
    };
  }, [sessionId, revision]);
  const control = (op: ComputerAdmin) => {
    void window.piarc
      .computerAdmin(op)
      .then(() => {
        setProblem('');
        setRevision((n) => n + 1);
      })
      .catch((e: unknown) => {
        setProblem(reason(e));
      });
  };
  const paused = details?.state === 'paused';
  return (
    <section className="computer-panel" aria-label={t('computer.details')}>
      <div className="computer-panel-head">
        <span className="computer-panel-target">{details?.targets.join(', ')}</span>
        <div className="computer-panel-actions">
          <Button
            size="small"
            onClick={() => {
              control({ op: paused ? 'resume' : 'pause' });
            }}
          >
            {t(paused ? 'computer.resume' : 'computer.pause')}
          </Button>
          <Button
            size="small"
            onClick={() => {
              control({ op: 'stop' });
            }}
          >
            {t('computer.stop')}
          </Button>
          <IconButton
            size="sm"
            label={t('computer.refresh')}
            onClick={() => {
              setRevision((n) => n + 1);
            }}
          >
            <ReloadIcon />
          </IconButton>
        </div>
      </div>
      {details?.url && (
        <img className="computer-panel-preview" src={details.url} alt={t('computer.preview')} />
      )}
      {details?.steps.length ? (
        <ol className="computer-panel-steps">
          {details.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      ) : null}
      {problem && (
        <p role="alert" className="computer-panel-problem">
          {problem}
        </p>
      )}
    </section>
  );
}
