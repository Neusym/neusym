import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { POINT_CONTEXT_BUILD } from '@neusym/contract-executor';
import { POINT_MEMORY_ADMIT } from '@neusym/contract-memory';
import inprocBusDriver from '@neusym/driver-bus-inproc';
import memoryStoreDriver from '@neusym/driver-store-memory';
import type { DriverDefinition } from '@neusym/sdk';
import { bootKitInIsolation } from '@neusym/testkit';
import ontologyKit from '../src/index.js';

const drivers = (): Map<string, DriverDefinition> =>
  new Map<string, DriverDefinition>([
    ['store', memoryStoreDriver],
    ['bus', inprocBusDriver],
  ]);

describe('@neusym/kit-ontology (standalone isolation)', () => {
  it('validates memory claims against declared terms/aliases and collects trusted ontology glossary', async () => {
    const h = await bootKitInIsolation(ontologyKit, {
      level: 'review',
      driverDefinitions: drivers(),
      kitConfig: {
        strictEntityTypes: true,
        terms: [
          {
            canonical: 'WorkOrder',
            aliases: ['WO', 'Ticket'],
            requiredFields: ['orderId'],
            allowedStatuses: ['open', 'closed'],
          },
        ],
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'tenant-a' });

      const unknown = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
        claimId: 'c1',
        source: 'run-1',
        content: { entityType: 'UnknownWidget', orderId: '1' },
      });
      assert.equal(unknown.decision, 'deny');
      assert.equal(unknown.code, 'ONTOLOGY_UNKNOWN_TERM');

      const missingField = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
        claimId: 'c2',
        source: 'run-1',
        content: { entityType: 'WO', status: 'open' },
      });
      assert.equal(missingField.decision, 'deny');
      assert.equal(missingField.code, 'ONTOLOGY_MISSING_FIELD');

      const badStatus = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
        claimId: 'c3',
        source: 'run-1',
        content: { entityType: 'Ticket', orderId: 'WO-1', status: 'bogus' },
      });
      assert.equal(badStatus.decision, 'deny');
      assert.equal(badStatus.code, 'ONTOLOGY_INVALID_STATUS');

      // review #81: strict typing refuses a fact whose content cannot declare a type at all.
      for (const content of ['a plain string', 42, ['WO']]) {
        const untyped = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, { claimId: 'c-raw', source: 'run-1', content });
        assert.equal(untyped.code, 'ONTOLOGY_MISSING_TERM', JSON.stringify(content));
        const fact = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, { claimId: 'c-raw', kind: 'fact', source: 'run-1', content });
        assert.equal(fact.code, 'ONTOLOGY_MISSING_TERM', JSON.stringify(content));
      }
      // Free-form episodes and preferences pass.
      for (const kind of ['episode', 'preference'] as const) {
        const freeForm = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, { claimId: 'c-ep', kind, source: 'run-1', content: 'Ran the check.' });
        assert.equal(freeForm.decision, 'allow', kind);
      }
      // So do structured ones that declare no term (a feedback episode, a consolidation's backing
      // claim, a style preference); a fact must still declare one.
      for (const [kind, content] of [
        ['episode', { topic: 'feedback:timeout', runId: 'r-1', rating: 'down', summary: 'Run r-1 rated down.' }],
        ['episode', { topic: 'deploy', summary: 'Consolidated.', consolidatedId: 'cons:deploy', sourceClaimIds: ['a'], version: 1 }],
        ['preference', { style: 'concise bullet lists' }],
      ] as const) {
        const structured = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, { claimId: 'c-obj', kind, source: 'run-1', content });
        assert.equal(structured.decision, 'allow', JSON.stringify(content));
      }
      for (const kind of ['fact', undefined] as const) {
        const untypedFact = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
          claimId: 'c-obj-fact',
          ...(kind !== undefined ? { kind } : {}),
          source: 'run-1',
          content: { summary: 'Deploys need two approvals.' },
        });
        assert.equal(untypedFact.code, 'ONTOLOGY_MISSING_TERM', String(kind));
      }
      // A structured episode that does declare a term is held to it.
      const typedEpisode = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
        claimId: 'c-obj-typed',
        kind: 'episode',
        source: 'run-1',
        content: { entityType: 'WO', status: 'open' },
      });
      assert.equal(typedEpisode.code, 'ONTOLOGY_MISSING_FIELD');

      const valid = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
        claimId: 'c4',
        source: 'run-1',
        content: { entityType: 'WO', orderId: 'WO-1', status: 'open' },
      });
      assert.equal(valid.decision, 'allow');

      const glossary = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      assert.equal(glossary.length, 1);
      assert.equal(glossary[0]?.kind, 'ontology_glossary');
      assert.equal(glossary[0]?.tainted, false);
    } finally {
      await h.stop();
    }
  });

  it('enforces declared fieldTypes and exposes allowedRelations in the ontology glossary', async () => {
    const h = await bootKitInIsolation(ontologyKit, {
      level: 'review',
      driverDefinitions: drivers(),
      kitConfig: {
        strictEntityTypes: true,
        terms: [
          {
            canonical: 'Contract',
            requiredFields: ['contractId', 'valueUsd'],
            fieldTypes: { contractId: 'string', valueUsd: 'number', mutual: 'boolean' },
            allowedStatuses: ['draft', 'executed'],
            allowedRelations: ['PARTY_TO', 'SUPERSEDES'],
          },
        ],
      },
    });
    try {
      const ctx = h.kernel.createContext({ tenantId: 'firm-1' });
      const wrongType = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
        claimId: 'c-bad-type',
        source: 'run-1',
        content: { entityType: 'Contract', contractId: 'C-1', valueUsd: 'not-a-number', status: 'draft' },
      });
      assert.equal(wrongType.decision, 'deny');
      assert.equal(wrongType.code, 'ONTOLOGY_INVALID_FIELD_TYPE');

      const ok = await h.kernel.runGuards(POINT_MEMORY_ADMIT, ctx, {
        claimId: 'c-ok',
        source: 'run-1',
        content: { entityType: 'Contract', contractId: 'C-1', valueUsd: 75000, mutual: true, status: 'draft' },
      });
      assert.equal(ok.decision, 'allow');

      const glossary = await h.kernel.runContextPipeline(POINT_CONTEXT_BUILD, ctx, {}, []);
      const terms = (glossary[0]!.content as { terms: { allowedRelations?: string[]; fieldTypes?: Record<string, string> }[] }).terms;
      assert.deepEqual(terms[0]!.allowedRelations, ['PARTY_TO', 'SUPERSEDES']);
      assert.equal(terms[0]!.fieldTypes?.valueUsd, 'number');
    } finally {
      await h.stop();
    }
  });
});
