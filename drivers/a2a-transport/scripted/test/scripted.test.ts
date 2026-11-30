import { describe, it } from 'node:test';
import { buildA2aTransportContractCases } from '@neusym/contract-a2a-transport';
import { createScriptedA2aTransportDriver } from '../src/index.js';

describe('@neusym/driver-a2a-transport-scripted (a2a-transport@1 contract suite)', () => {
  for (const tc of buildA2aTransportContractCases(() => ({
    transport: createScriptedA2aTransportDriver({
      peers: {
        partner: {
          card: {
            protocolVersion: '1.0',
            name: 'Partner Agent',
            url: 'https://partner.example.test/a2a/v1/rpc',
            version: '1.0.0',
            skills: [{ id: 'summarize', name: 'Summarize' }],
          },
        },
      },
    }),
    tenantId: 't1',
    peer: 'partner',
  }))) {
    it(`contract: ${tc.name}`, () => tc.run());
  }
});
