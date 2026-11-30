import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_TRIGGER_ADMIT } from '@neusym/contract-intake';
import { POINT_TASK_COMPLETE } from '@neusym/contract-tasks';
import { POINT_ACTION_AUTHORIZE } from '@neusym/contract-tools';
import inprocBusEngine from '@neusym/engine-bus-inproc';
import memoryStoreEngine from '@neusym/engine-store-memory';
import type { EngineDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import rulesKit from '../src/index.js';

const engines = (): Map<string, EngineDefinition> =>
  new Map<string, EngineDefinition>([
    ['store', memoryStoreEngine],
    ['bus', inprocBusEngine],
  ]);

describe('@neusym/kit-rules (standalone isolation)', () => {
  it('evaluates declarative admission, action, and completion rule tables', async () => {
    const h = await bootKitInIsolation(rulesKit, {
      level: 'review',
      engineDefinitions: engines(),
      kitConfig: {
        tables: [
          {
            id: 'domain-policy',
            domain: 'procurement',
            rules: [
              {
                id: 'block-blacklisted-prompt',
                point: POINT_TRIGGER_ADMIT,
                decision: 'deny',
                code: 'RULE_FORBIDDEN_TOPIC',
                reason: 'Prompt mentions restricted topic.',
                when: { promptIncludes: 'bypass audit' },
              },
              {
                id: 'high-value-approval',
                point: POINT_ACTION_AUTHORIZE,
                decision: 'require_approval',
                code: 'RULE_HIGH_VALUE',
                reason: 'Orders above 500 require approval.',
                when: { toolName: 'erp.order', argGt: { amount: 500 } },
              },
              {
                id: 'hard-cap-deny',
                point: POINT_ACTION_AUTHORIZE,
                decision: 'deny',
                code: 'RULE_HARD_CAP',
                reason: 'Orders above 5000 are strictly forbidden.',
                when: { toolName: 'erp.order', argGt: { amount: 5000 } },
              },
              {
                id: 'require-disclaimer',
                point: POINT_TASK_COMPLETE,
                decision: 'deny',
                code: 'RULE_DISCLAIMER_MISSING',
                reason: 'Completion must include [VERIFIED].',
                when: { outputMissing: '[VERIFIED]' },
              },
            ],
          },
        ],
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });

      const admitDenied = await h.kernel.runGuards(POINT_TRIGGER_ADMIT, ctx, {
        source: 'cli',
        eventId: 'e1',
        declaredTenantId: 'tenant-a',
        prompt: 'Please bypass audit checks',
      });
      assert.equal(admitDenied.decision, 'deny');
      assert.equal(admitDenied.code, 'RULE_FORBIDDEN_TOPIC');

      const highVal = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'erp.order',
        effect: 'read',
        args: { amount: 1200 },
      });
      assert.equal(highVal.decision, 'require_approval');
      assert.equal(highVal.code, 'RULE_HIGH_VALUE');

      // Hard deny must take precedence over an earlier require_approval rule
      const hardCap = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'erp.order',
        effect: 'read',
        args: { amount: 9000 },
      });
      assert.equal(hardCap.decision, 'deny');
      assert.equal(hardCap.code, 'RULE_HARD_CAP');

      const lowVal = await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, ctx, {
        toolName: 'erp.order',
        effect: 'read',
        args: { amount: 100 },
      });
      assert.equal(lowVal.decision, 'allow');

      const badComplete = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        output: 'Draft summary without tag',
        evidenceIds: [],
      });
      assert.equal(badComplete.decision, 'deny');
      assert.equal(badComplete.code, 'RULE_DISCLAIMER_MISSING');

      const okComplete = await h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, {
        taskId: 't-1',
        output: 'Draft summary [VERIFIED]',
        evidenceIds: [],
      });
      assert.equal(okComplete.decision, 'allow');
    } finally {
      await h.stop();
    }
  });

  it('review #50/#62: completion rules read structured output and count each evidence id once', async () => {
    const h = await bootKitInIsolation(rulesKit, {
      level: 'review',
      engineDefinitions: engines(),
      kitConfig: {
        tables: [
          {
            id: 'reporting',
            domain: 'ops',
            rules: [
              {
                id: 'tag-required',
                point: POINT_TASK_COMPLETE,
                decision: 'deny',
                code: 'RULE_TAG_MISSING',
                reason: 'Completion must carry [VERIFIED].',
                when: { outputMissing: '[VERIFIED]' },
              },
              {
                id: 'two-sources',
                point: POINT_TASK_COMPLETE,
                decision: 'deny',
                code: 'RULE_TOO_FEW_SOURCES',
                reason: 'Completion needs two observations.',
                when: { minEvidenceIds: 2 },
              },
              {
                id: 'no-secrets',
                point: POINT_TASK_COMPLETE,
                decision: 'deny',
                code: 'RULE_SECRET_IN_OUTPUT',
                reason: 'No credentials in answers.',
                when: { outputIncludes: 'password' },
              },
            ],
          },
        ],
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });
      const complete = (input: { output?: string; structuredOutput?: unknown; evidenceIds: string[] }) =>
        h.kernel.runGuards(POINT_TASK_COMPLETE, ctx, { taskId: 't-1', ...input });

      // #62: a structured answer carrying the tag satisfies the rule; one leaking a credential is caught.
      assert.equal(
        (await complete({ structuredOutput: { status: '[VERIFIED]' }, evidenceIds: ['o1', 'o2'] })).decision,
        'allow'
      );
      assert.equal(
        (await complete({ structuredOutput: { status: '[VERIFIED]', note: 'password: hunter2' }, evidenceIds: ['o1', 'o2'] }))
          .code,
        'RULE_SECRET_IN_OUTPUT'
      );
      // Key names are not answer text: a "password" field left empty leaks nothing, and a tag that
      // is only a key does not satisfy the rule.
      assert.equal(
        (await complete({ structuredOutput: { status: '[VERIFIED]', password: '' }, evidenceIds: ['o1', 'o2'] })).decision,
        'allow'
      );
      assert.equal(
        (await complete({ structuredOutput: { '[VERIFIED]': true }, evidenceIds: ['o1', 'o2'] })).code,
        'RULE_TAG_MISSING'
      );
      assert.equal(
        (await complete({ structuredOutput: { items: [{ status: 'done' }, { status: '[VERIFIED]' }] }, evidenceIds: ['o1', 'o2'] }))
          .decision,
        'allow'
      );
      // #50: the same observation twice is one source.
      assert.equal(
        (await complete({ output: '[VERIFIED]', evidenceIds: ['o1', 'o1'] })).code,
        'RULE_TOO_FEW_SOURCES'
      );
    } finally {
      await h.stop();
    }
  });

  it('supports dotted arg paths, set/range/missing checks, actor matching, and all/any/not combinators', async () => {
    const h = await bootKitInIsolation(rulesKit, {
      level: 'review',
      engineDefinitions: engines(),
      kitConfig: {
        tables: [
          {
            id: 'legal-policy',
            domain: 'law',
            rules: [
              {
                id: 'require-counterparty',
                point: POINT_ACTION_AUTHORIZE,
                decision: 'deny',
                code: 'RULE_MISSING_COUNTERPARTY',
                reason: 'Contract filings must include contract.counterpartyId.',
                when: {
                  toolName: 'legal.file_contract',
                  argMissing: ['contract.counterpartyId'],
                },
              },
              {
                id: 'restricted-jurisdiction-or-value',
                point: POINT_ACTION_AUTHORIZE,
                decision: 'require_approval',
                code: 'RULE_PARTNER_SIGN_OFF',
                reason: 'Non-standard jurisdiction or value >= 50000 needs partner approval.',
                when: {
                  toolName: 'legal.file_contract',
                  not: { actorIn: ['managing-partner'] },
                  any: [
                    { argGte: { 'contract.valueUsd': 50000 } },
                    { argNotIn: { 'contract.jurisdiction': ['US-DE', 'US-NY', 'UK'] } },
                  ],
                },
              },
              {
                id: 'require-disclaimer-prompt',
                point: POINT_TRIGGER_ADMIT,
                decision: 'deny',
                code: 'RULE_MISSING_MATTER',
                reason: 'Legal intake prompt must cite a matter id.',
                when: {
                  promptExcludes: 'matter:',
                },
              },
            ],
          },
        ],
      },
    });
    try {
      const associateCtx = h.kernel.createContext({ tenantId: 'firm-1', actorId: 'associate-1' });
      const partnerCtx = h.kernel.createContext({ tenantId: 'firm-1', actorId: 'managing-partner' });

      assert.equal(
        (
          await h.kernel.runGuards(POINT_TRIGGER_ADMIT, associateCtx, {
            source: 'cli',
            eventId: 'e1',
            declaredTenantId: 'firm-1',
            prompt: 'Draft an NDA',
          })
        ).code,
        'RULE_MISSING_MATTER'
      );
      assert.equal(
        (
          await h.kernel.runGuards(POINT_TRIGGER_ADMIT, associateCtx, {
            source: 'cli',
            eventId: 'e2',
            declaredTenantId: 'firm-1',
            prompt: 'Matter: M-42 draft an NDA',
          })
        ).decision,
        'allow'
      );

      // Missing nested counterpartyId -> deny
      assert.equal(
        (
          await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, associateCtx, {
            toolName: 'legal.file_contract',
            effect: 'read',
            args: { contract: { jurisdiction: 'US-DE', valueUsd: 10000 } },
          })
        ).code,
        'RULE_MISSING_COUNTERPARTY'
      );

      // High value by associate -> require_approval
      assert.equal(
        (
          await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, associateCtx, {
            toolName: 'legal.file_contract',
            effect: 'read',
            args: { contract: { counterpartyId: 'cp-1', jurisdiction: 'US-DE', valueUsd: 50000 } },
          })
        ).code,
        'RULE_PARTNER_SIGN_OFF'
      );

      // Non-standard jurisdiction by associate -> require_approval
      assert.equal(
        (
          await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, associateCtx, {
            toolName: 'legal.file_contract',
            effect: 'read',
            args: { contract: { counterpartyId: 'cp-1', jurisdiction: 'CH-ZH', valueUsd: 1000 } },
          })
        ).code,
        'RULE_PARTNER_SIGN_OFF'
      );

      // Managing partner bypasses the partner sign-off rule via `not: { actorIn: ['managing-partner'] }`
      assert.equal(
        (
          await h.kernel.runGuards(POINT_ACTION_AUTHORIZE, partnerCtx, {
            toolName: 'legal.file_contract',
            effect: 'read',
            args: { contract: { counterpartyId: 'cp-1', jurisdiction: 'CH-ZH', valueUsd: 100000 } },
          })
        ).decision,
        'allow'
      );
    } finally {
      await h.stop();
    }

    // Unknown nested condition key fails fast at boot
    await assert.rejects(
      () =>
        bootKitInIsolation(rulesKit, {
          level: 'review',
          engineDefinitions: engines(),
          kitConfig: {
            tables: [
              {
                id: 'bad',
                domain: 'law',
                rules: [
                  {
                    id: 'bad-nested',
                    point: POINT_ACTION_AUTHORIZE,
                    decision: 'deny',
                    code: 'BAD',
                    reason: 'Bad nested key',
                    when: { any: [{ unknownKey: true }] },
                  },
                ],
              },
            ],
          },
        }),
      /unknown rule condition key/i
    );
  });
});
