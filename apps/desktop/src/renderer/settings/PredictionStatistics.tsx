import { useState } from 'react';

import { useApp } from '../app/app-context.js';
import { clearPredictionReport, localPredictionReport } from '../composer/prediction-metrics.js';
import { ChevronRightIcon } from '../shell/icons.js';

export function PredictionStatistics() {
  const { t, format } = useApp();
  const [report, setReport] = useState(localPredictionReport);
  const [copyState, setCopyState] = useState<'copied' | 'copyFailed'>();
  const hasActivity = report.eligible > 0 || report.sent > 0;

  function refresh() {
    setReport(localPredictionReport());
    setCopyState(undefined);
  }

  async function copyDiagnostics() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
      setCopyState('copied');
    } catch {
      setCopyState('copyFailed');
    }
  }

  return (
    <details className="prediction-stats" data-testid="prediction-stats" onToggle={refresh}>
      <summary>
        <span className="prediction-stats-title">{t('settings.predictions.report')}</span>
        <span className="prediction-stats-summary">
          {hasActivity
            ? t('settings.predictions.window', { count: report.eligible })
            : t('settings.predictions.empty')}
        </span>
        <ChevronRightIcon size={16} />
      </summary>
      <div className="prediction-stats-body">
        {hasActivity ? (
          <>
            <dl className="prediction-stats-metrics">
              {(['displayed', 'accepted', 'sent'] as const).map((key) => (
                <div key={key}>
                  <dt>{t(`settings.predictions.${key}`)}</dt>
                  <dd data-testid={`prediction-stat-${key}`}>{format.number(report[key])}</dd>
                </div>
              ))}
            </dl>
            <p className="prediction-stats-activity">
              <span>
                {t('settings.predictions.activity', {
                  requested: report.requested,
                  skipped: report.skipped,
                })}
              </span>
              {report.adoptionRate !== null && (
                <span>
                  {t('settings.predictions.adoption', {
                    rate: format.number(report.adoptionRate, {
                      style: 'percent',
                      maximumFractionDigits: 1,
                    }),
                  })}
                </span>
              )}
            </p>
          </>
        ) : (
          <p className="prediction-stats-empty">{t('settings.predictions.emptyHint')}</p>
        )}
        <footer className="prediction-stats-actions">
          <button
            type="button"
            className="button"
            disabled={!hasActivity}
            onClick={() => {
              clearPredictionReport();
              refresh();
            }}
          >
            {t('settings.predictions.clear')}
          </button>
          <button
            type="button"
            className="button"
            onClick={() => {
              void copyDiagnostics();
            }}
          >
            {t(
              copyState === 'copied' ? 'settings.predictions.copied' : 'settings.predictions.copy',
            )}
          </button>
        </footer>
        <span
          role="status"
          className={copyState === 'copyFailed' ? 'form-error' : 'visually-hidden'}
        >
          {copyState && t(`settings.predictions.${copyState}`)}
        </span>
      </div>
    </details>
  );
}
