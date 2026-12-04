import { expect, it } from 'vitest';
import { adoptionDistance } from './prediction-distance.js';
import {
  clearPredictionReport,
  localPredictionReport,
  predictionCounts,
  recordPredictionCost,
  recordPredictionSend,
  uncertainPredictionCost,
} from './prediction-metrics.js';

it('counts graphemes, including a family emoji, accents and CJK', () => {
  expect(adoptionDistance('👩‍👩‍👦测e\u0301', '👩‍👩‍👦試e\u0301')).toEqual({
    distance: 1,
    normalized: 1 / 3,
    estimatedSaved: 1,
  });
});
it('separates exposure, acceptance, actual sends, edits, and unreported costs', () => {
  clearPredictionReport();
  Object.assign(predictionCounts, { eligible: 10, displayed: 5, accepted: 3 });
  const row = recordPredictionCost(
    {
      model: { provider: 'custom-private-tenant', id: 'private-model' },
      input: 30,
      output: 8,
      cacheWrite: 0,
      cacheRead: 0,
      cost: 0.02,
    },
    120,
    'toolWork',
    { localMs: 2, providerMs: 110 },
  );
  recordPredictionSend('验证测试结果', '验证测试结果', row);
  recordPredictionSend('Run the build', 'Run the build.', row);
  expect(localPredictionReport()).toMatchObject({
    acceptanceRate: 0.6,
    adoptionRate: 0.4,
    exactAdoptionRate: 0.2,
    coverage: 0.5,
    usefulAdoptionYield: 0.2,
    costPerUsefulAdoptionUsd: 0.01,
    unresolvedCosts: 0,
    editedBeforeSend: 1,
  });
  expect(JSON.stringify(localPredictionReport())).not.toMatch(
    /private-model|private-tenant|Run the build|验证测试/u,
  );
  uncertainPredictionCost();
  expect(localPredictionReport().costPerUsefulAdoptionUsd).toBeNull();
  clearPredictionReport();
  expect(localPredictionReport().groups).toEqual({});
});
