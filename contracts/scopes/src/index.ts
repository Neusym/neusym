import assert from 'node:assert/strict';
import type { EventContract, PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SCOPES_PORT = 'scopes@1' as const;

export const SCOPES_CONTRACT: PortContract = {
  port: SCOPES_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  hostMembers: contractJson.hostMembers,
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
 *
 * An actor may hold several scopes, each its own grant with its own id, revoked on its own. Every
 * decision weighs all of them: an actor with no scope is unrestricted; otherwise something is allowed
 * only when an active scope allows it, and a revoked scope never allows anything.
 */
export interface ScopesPort {
  /**
   * Grants an actor a scope. Host only (`hostMembers`, contract review #20): granting and revoking
   * scopes is an operator's act, so kits that read scopes through this port never get it.
   */
  grantScope(ctx: RuntimeContext, scope: Omit<ScopeRecord, 'revoked'>): Promise<ScopeRecord>;
  /** Revokes one scope for good. Host only, like `grantScope`. */
  revokeScope(ctx: RuntimeContext, scopeId: string): Promise<void>;
  /** Every scope granted to the actor, active and revoked, by id. */
  listActorScopes(ctx: RuntimeContext, actorId: string): Promise<readonly ScopeRecord[]>;
  /** One of the actor's scopes: an active one when it has any (lowest id first), else a revoked one. */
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
      name: 'weighs every scope of an actor: an active one allows, a revoked one never does',
      run: () =>
        withFixture(async ({ scopes, ctx, actorCtx }) => {
          await scopes.grantScope(actorCtx, { id: 'sc-a', tenantId: ctx.tenantId, actorId: 'actor-1', allowedProducers: ['cli'] });
          await scopes.grantScope(actorCtx, { id: 'sc-b', tenantId: ctx.tenantId, actorId: 'actor-1', allowedProducers: ['webhook'] });
          assert.equal(await scopes.isProducerAllowed(actorCtx, 'cli'), true);
          assert.equal(await scopes.isProducerAllowed(actorCtx, 'webhook'), true);

          // Revoking one scope takes away what only it allowed, and nothing the other allows.
          await scopes.revokeScope(actorCtx, 'sc-b');
          assert.equal(await scopes.isProducerAllowed(actorCtx, 'webhook'), false);
          assert.equal(await scopes.isProducerAllowed(actorCtx, 'cli'), true);
          assert.equal((await scopes.getActorScope(actorCtx, 'actor-1'))?.id, 'sc-a');
          assert.deepEqual(
            (await scopes.listActorScopes(actorCtx, 'actor-1')).map((sc) => [sc.id, sc.revoked]),
            [
              ['sc-a', false],
              ['sc-b', true],
            ]
          );

          await scopes.revokeScope(actorCtx, 'sc-a');
          assert.equal(await scopes.isProducerAllowed(actorCtx, 'cli'), false);
          assert.equal((await scopes.getActorScope(actorCtx, 'actor-1'))?.revoked, true);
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
