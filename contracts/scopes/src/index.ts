import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SCOPES_PORT = 'scopes@1' as const;

export const SCOPES_CONTRACT: PortContract = {
  port: SCOPES_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export const EVENT_SCOPE_REVOKED = 'scope.revoked' as const;

/** The events this contract owns. */
export const SCOPES_EVENTS: readonly EventContract[] = contractJson.events as readonly EventContract[];

export interface ScopeRevokedPayload {
  readonly scopeId: string;
  readonly actorId: string;
}

export interface ScopeRecord {
  id: string;
  tenantId: string;
  actorId: string;
  allowedProducers?: readonly string[];
  revoked: boolean;
}

/**
 * Actor scopes inside one tenant. Every method acts on `ctx.tenantId` only. Cross-tenant data-loss
 * markers are not part of this port: they are registered by the operator through `dlp@1`.
 */
export interface ScopesPort {
  grantScope(ctx: RuntimeContext, scope: Omit<ScopeRecord, 'revoked'>): Promise<ScopeRecord>;
  revokeScope(ctx: RuntimeContext, scopeId: string): Promise<void>;
  getActorScope(ctx: RuntimeContext, actorId: string): Promise<ScopeRecord | undefined>;
  isProducerAllowed(ctx: RuntimeContext, producerId: string): Promise<boolean>;
}

export interface ScopesContractFixture {
  scopes: ScopesPort;
  ctx: RuntimeContext;
  /**
   * A context for the same tenant issued for actor `actor-1` (the kernel binds the actor to the
   * context, so it cannot be set on a copy).
   */
  actorCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type ScopesContractFixtureBuilder = () => Promise<ScopesContractFixture> | ScopesContractFixture;

export interface ScopesContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildScopesContractCases(
  createFixture: ScopesContractFixtureBuilder
): readonly ScopesContractCase[] {
  const withFixture = async (body: (f: ScopesContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'grants, queries, enforces producer allow-lists, and revokes actor scopes',
      run: () =>
        withFixture(async ({ scopes, ctx, actorCtx }) => {
          assert.equal(actorCtx.actorId, 'actor-1');
          const granted = await scopes.grantScope(actorCtx, {
            id: 'sc-1',
            tenantId: ctx.tenantId,
            actorId: 'actor-1',
            allowedProducers: ['cli'],
          });
          assert.equal(granted.revoked, false);
          assert.equal((await scopes.getActorScope(actorCtx, 'actor-1'))?.id, 'sc-1');
          assert.equal(await scopes.isProducerAllowed(actorCtx, 'cli'), true);
          assert.equal(await scopes.isProducerAllowed(actorCtx, 'other-hook'), false);

          await scopes.revokeScope(actorCtx, 'sc-1');
          assert.equal((await scopes.getActorScope(actorCtx, 'actor-1'))?.revoked, true);
          assert.equal(await scopes.isProducerAllowed(actorCtx, 'cli'), false);
        }),
    },
    {
      name: 'stores a scope under the context tenant, whatever tenant the record names',
      run: () =>
        withFixture(async ({ scopes, ctx }) => {
          const granted = await scopes.grantScope(ctx, {
            id: 'sc-foreign',
            tenantId: 'some-other-tenant',
            actorId: 'actor-2',
          });
          assert.equal(granted.tenantId, ctx.tenantId);
        }),
    },
  ];
}
