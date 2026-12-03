import { expect, it } from 'vitest';
import { developmentMeter, SKILL_BODY } from './development-cases.mjs';

it('counts wire sections and unique results without retaining task text', () => {
  const meter = developmentMeter();
  const file = 'queries/list.sql';
  /** @param {string} id @param {string} name @param {Record<string,unknown>} args */
  const call = (id, name, args) => ({
    role: 'assistant',
    tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
  });
  /** @param {string} id @param {string} content */
  const done = (id, content) => ({ role: 'tool', tool_call_id: id, content });
  const messages = [
    { role: 'system', content: '<identity>\n示例\n</identity>' },
    { role: 'user', content: '[PiArc reminder] Fixture-only help.' },
    call('e', 'Edit', { path: file }),
    done('e', 'Found 2 occurrences.'),
    call('unique', 'Edit', { path: file }),
    done('unique', 'Successfully replaced 1 block(s).'),
    call('skill', 'Skill', { skill: 'queue-routing' }),
    done('skill', SKILL_BODY),
    {
      role: 'tool',
      tool_call_id: 'read',
      content: 'file is unchanged since your last Read of it with the same range',
    },
  ];
  const tools = [{ type: 'function', function: { name: 'Edit' } }];
  meter.observe(messages, tools, 1000);
  meter.observe(messages, tools, 1000);
  const data = meter.data();
  expect(data).toMatchObject({
    observedCalls: 3,
    ambiguousFileOpportunities: 1,
    rereadAfterAmbiguity: 0,
    successfulUniqueEditAfterAmbiguity: 1,
    correctSkillCalls: 1,
    skillBodies: 1,
  });
  expect(data.requests[0]).toMatchObject({
    sections: { identity: 6 },
    toolNames: ['Edit'],
    reminders: 1,
    stubMessages: 1,
    skillBodyInSystem: false,
    skillBodyInResults: true,
  });
  expect(JSON.stringify(data)).not.toContain(SKILL_BODY);
});
