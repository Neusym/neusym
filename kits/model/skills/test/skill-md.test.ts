import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import type { EngineDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import skillsKit, {
  matchesSkillTriggers,
  parseSkillMarkdown,
  validateSkillPackage,
} from '../src/index.js';

const SAMPLE_SKILL_MD = `---
id: anomaly-triage
workKind: diagnostics
title: Anomaly Triage Playbook
triggers: [anomaly, latency, spike]
---
1. Check recent metric baselines.
2. Verify whether deployments changed within the window.
`;

describe('@neusym/kit-skills SKILL.md parser, validator, and trigger matcher module', () => {
  it('parses and validates SKILL.md frontmatter, triggers, and Markdown instructions', () => {
    const parsed = parseSkillMarkdown(SAMPLE_SKILL_MD);
    assert.equal(parsed.id, 'anomaly-triage');
    assert.equal(parsed.workKind, 'diagnostics');
    assert.equal(parsed.title, 'Anomaly Triage Playbook');
    assert.deepEqual(parsed.triggers, ['anomaly', 'latency', 'spike']);
    assert.match(parsed.instructions, /Check recent metric baselines/);
    assert.deepEqual(validateSkillPackage(parsed), []);

    assert.equal(matchesSkillTriggers(parsed, 'Investigate the latency regression'), true);
    assert.equal(matchesSkillTriggers(parsed, 'Update user profile'), false);
    assert.equal(matchesSkillTriggers({ ...parsed, triggers: undefined }, 'Anything'), true);
  });

  it('rejects malformed SKILL.md frontmatter or invalid skill ids', () => {
    assert.throws(() => parseSkillMarkdown('No frontmatter here'), /must begin with YAML frontmatter/);
    assert.throws(
      () =>
        parseSkillMarkdown(`---
id: INVALID ID WITH SPACES
workKind: ops
title: Bad
---
Body`),
      /Invalid SKILL\.md/
    );
  });

  it('boots skillsKit with markdownPackages and contributes parsed skill playbooks to context.build', async () => {
    const harness = await bootKitInIsolation(skillsKit, {
      kitConfig: { markdownPackages: [SAMPLE_SKILL_MD] },
      engineDefinitions: new Map<string, EngineDefinition>([
        ['store', memoryStoreEngine],
        ['bus', inprocBusEngine],
      ]),
    });
    try {
      const ctx = harness.kernel.createContext({ tenantId: 't1' });
      const items = await harness.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, { taskId: 'task_1' }, []);
      assert.equal(items.length, 1);
      assert.equal(items[0]!.id, 'skill:anomaly-triage');
      assert.equal((items[0]!.content as { title: string }).title, 'Anomaly Triage Playbook');
    } finally {
      await harness.stop();
    }
  });
});
