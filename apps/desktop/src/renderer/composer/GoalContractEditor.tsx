import type { GoalContract, GoalCriterion, GoalMethod } from '@piarc/protocol';
import { useT } from '../app/app-context.js';
import type { GoalView } from './use-goal.js';

export function GoalContractEditor({ v, d }: { v: GoalView; d: GoalContract }) {
  const t = useT();
  const update = (patch: Partial<GoalContract>) => {
    v.setDraft({ ...d, ...patch });
  };
  const item = (id: string, patch: Partial<GoalCriterion>) => {
    update({ criteria: d.criteria.map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  };
  return (
    <form
      className="goal-editor"
      onSubmit={(e) => {
        e.preventDefault();
        if (d.criteria.length)
          void v.change(v.expected.current ? 'edit' : 'draft', { contract: d }, v.expected.current);
      }}
    >
      <label>
        {t('goal.objective')}
        <textarea
          required
          maxLength={4000}
          value={d.objective}
          onChange={(e) => {
            update({ objective: e.target.value });
          }}
        />
      </label>
      <label>
        {t('goal.constraints')}
        <input
          maxLength={4000}
          value={d.constraints}
          onChange={(e) => {
            update({ constraints: e.target.value });
          }}
        />
      </label>
      {d.criteria.map((c) => (
        <div className="goal-criterion-edit" key={c.id}>
          <input
            aria-label={t('goal.criterion')}
            required
            maxLength={240}
            value={c.text}
            onChange={(e) => {
              item(c.id, { text: e.target.value });
            }}
          />
          <select
            aria-label={t('goal.method')}
            value={c.method}
            onChange={(e) => {
              item(c.id, { method: e.target.value as GoalMethod });
            }}
          >
            {(['nodeTest', 'semantic', 'human'] as const).map((m) => (
              <option key={m} value={m}>
                {t(`goal.method.${m}`)}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={d.criteria.length === 1}
            onClick={() => {
              update({ criteria: d.criteria.filter((x) => x.id !== c.id) });
            }}
          >
            {t('goal.remove')}
          </button>
          {c.method === 'nodeTest' ? (
            <input
              required
              placeholder={t('goal.commandHint')}
              aria-label={t('goal.command')}
              value={c.target ?? ''}
              onChange={(e) => {
                item(c.id, { target: e.target.value });
              }}
            />
          ) : null}
          {c.method !== 'human' ? (
            <input
              aria-label={t('goal.platform')}
              placeholder={t('goal.platform')}
              value={c.platform ?? ''}
              onChange={(e) => {
                item(c.id, { platform: e.target.value });
              }}
            />
          ) : null}
        </div>
      ))}
      <button
        type="button"
        disabled={d.criteria.length >= 32}
        onClick={() => {
          update({
            criteria: [...d.criteria, { id: crypto.randomUUID(), text: '', method: 'human' }],
          });
        }}
      >
        {t('goal.addCriterion')}
      </button>
      <div className="goal-budgets">
        {(['turns', 'tokens', 'minutes'] as const).map((k) => (
          <label key={k}>
            {t(`goal.budget.${k}`)}
            <input
              type="number"
              min={1}
              max={{ turns: 100, tokens: 10000000, minutes: 1440 }[k]}
              required
              value={d.budget[k]}
              onChange={(e) => {
                update({ budget: { ...d.budget, [k]: Number(e.target.value) } });
              }}
            />
          </label>
        ))}
      </div>
      <details>
        <summary>{t('goal.advancedBudget')}</summary>
        <div className="goal-budgets">
          <label>
            {t('goal.costLimit')}
            <input
              type="number"
              min="0.000001"
              step="0.000001"
              max="1000"
              value={d.budget.maxCostMicros == null ? '' : d.budget.maxCostMicros / 1000000}
              onChange={(e) => {
                update({
                  budget: {
                    ...d.budget,
                    maxCostMicros:
                      e.target.value === '' ? null : Math.round(Number(e.target.value) * 1000000),
                  },
                });
              }}
            />
          </label>
          <label>
            {t('goal.mediaCredits')}
            <input
              type="number"
              min={0}
              max={100000}
              value={d.budget.mediaCredits ?? 0}
              onChange={(e) => {
                update({ budget: { ...d.budget, mediaCredits: Number(e.target.value) } });
              }}
            />
          </label>
        </div>
      </details>
      <label className="goal-check">
        <input
          type="checkbox"
          checked={d.budget.strictTokens === true}
          onChange={(e) => {
            update({ budget: { ...d.budget, strictTokens: e.target.checked } });
          }}
        />
        {t('goal.strict')}
      </label>
      <small>{t(d.budget.strictTokens ? 'goal.strictHint' : 'goal.meteredHint')}</small>
      <div className="goal-actions">
        <button
          type="button"
          onClick={() => {
            v.setArchive(true);
          }}
        >
          {t('goal.history')}
        </button>
        <button
          type="button"
          onClick={() => {
            v.setDraft(null);
          }}
        >
          {t('dialog.cancel')}
        </button>
        <button type="submit" className="button button-primary" disabled={v.busy}>
          {t('goal.save')}
        </button>
      </div>
    </form>
  );
}
