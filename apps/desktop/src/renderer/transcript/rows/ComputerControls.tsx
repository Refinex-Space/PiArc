import { useEffect, useState } from 'react';
import { useT } from '../../app/app-context.js';
import { Button } from '../../app/Button.js';
import { reason } from '../../shell/errors.js';
import type { ComputerAdmin } from '../../../shared/computer.js';
function record(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
export function ComputerControls({ sessionId }: { readonly sessionId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<{
    targets: string[];
    state: string;
    url?: string;
    steps: string[];
  } | null>(null);
  const [problem, setProblem] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!open) return;
    let current = true;
    void window.piarc
      .computerAdmin({ op: 'detail', sessionId })
      .then((raw) => {
        const v: unknown = JSON.parse(raw);
        if (!current || !record(v)) return;
        const preview = record(v.preview) ? v.preview : undefined;
        setDetails({
          targets: Array.isArray(v.targets)
            ? v.targets.flatMap((x: unknown) =>
                record(x) && typeof x.name === 'string' ? [x.name] : [],
              )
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
        });
      })
      .catch((e: unknown) => {
        if (current) setProblem(reason(e));
      });
    return () => {
      current = false;
    };
  }, [open, sessionId, revision]);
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
  return (
    <section>
      <Button
        size="small"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {t('computer.details')}
      </Button>
      {open && (
        <div className="tool-output">
          {details?.targets.join(', ')}
          {details?.url && (
            <img src={details.url} alt={t('computer.preview')} style={{ maxWidth: '100%' }} />
          )}
          {details?.steps.length ? (
            <ul>
              {details.steps.map((s, i) => (
                <li key={i}>{s}</li>
              ))}
            </ul>
          ) : null}
          <Button
            size="small"
            onClick={() => {
              control({ op: details?.state === 'paused' ? 'resume' : 'pause' });
            }}
          >
            {t(details?.state === 'paused' ? 'computer.resume' : 'computer.pause')}
          </Button>
          <Button
            size="small"
            onClick={() => {
              control({ op: 'stop' });
            }}
          >
            {t('computer.stop')}
          </Button>
          <Button
            size="small"
            onClick={() => {
              setRevision((n) => n + 1);
            }}
          >
            {t('computer.refresh')}
          </Button>
          {problem && <p role="alert">{problem}</p>}
        </div>
      )}
    </section>
  );
}
