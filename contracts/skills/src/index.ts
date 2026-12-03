import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SKILLS_PORT = 'skills@1' as const;

export const SKILLS_CONTRACT: PortContract = {
  port: SKILLS_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export interface SkillScriptSpec {
  readonly command: string;
  readonly args?: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
}

export interface SkillPackageConfig {
  readonly id: string;
  readonly workKind: string;
  readonly title: string;
  readonly instructions: string;
  readonly triggers?: readonly string[];
  readonly script?: SkillScriptSpec;
}

export interface SkillVersionRecord {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly workKind: string;
  readonly title: string;
  readonly instructions: string;
  readonly triggers?: readonly string[];
  readonly script?: SkillScriptSpec;
  readonly specHash: string;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface RegisterSkillInput {
  readonly name: string;
  readonly workKind: string;
  readonly title: string;
  readonly instructions: string;
  readonly triggers?: readonly string[];
  readonly script?: SkillScriptSpec;
}

export interface ActivateSkillInput {
  readonly skillVersionId: string;
  readonly releaseId?: string;
}

export interface ActiveSkillPointer {
  readonly name: string;
  readonly skillVersionId: string;
  readonly version: number;
  readonly releaseId?: string;
  readonly activatedAt: string;
  readonly activatedBy?: string;
}

export interface SkillsPort {
  registerSkill(ctx: RuntimeContext, input: RegisterSkillInput): Promise<SkillVersionRecord>;
  getSkill(ctx: RuntimeContext, skillVersionId: string): Promise<SkillVersionRecord | undefined>;
  listSkills(ctx: RuntimeContext, name?: string): Promise<readonly SkillVersionRecord[]>;
  setActiveSkill(ctx: RuntimeContext, input: ActivateSkillInput): Promise<ActiveSkillPointer>;
  getActiveSkill(ctx: RuntimeContext, name: string): Promise<ActiveSkillPointer | undefined>;
  listActiveSkills(ctx: RuntimeContext): Promise<readonly SkillVersionRecord[]>;
  /**
   * Switches the tenant's active version of `name` off, so no versioned instructions of it are
   * served any more. Returns the pointer that was removed, or `undefined` when nothing was active.
   * A static package of the same name from kit config is not tenant state and applies again.
   */
  deactivateSkill?(ctx: RuntimeContext, name: string): Promise<ActiveSkillPointer | undefined>;
  /**
   * Binds an inactive candidate version for shadow-mode evaluation under `ctx.traceId` without
   * mutating the live active pointer. Pass `undefined` to clear. Ignored in live mode.
   * Candidates of several skills may be bound for one trace; a provider may refuse a second version
   * of a skill already bound there, and should keep bindings where every process sharing the store
   * sees them.
   */
  setShadowSkillOverride?(ctx: RuntimeContext, skillVersionId: string | undefined): Promise<void>;
}

export interface SkillsContractFixture {
  skills: SkillsPort;
  ctx: RuntimeContext;
  otherTenantCtx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export type SkillsContractFixtureBuilder = () => Promise<SkillsContractFixture> | SkillsContractFixture;

export interface SkillsContractCase {
  name: string;
  run(): Promise<void>;
}

export function buildSkillsContractCases(
  createFixture: SkillsContractFixtureBuilder
): readonly SkillsContractCase[] {
  const withFixture = async (body: (f: SkillsContractFixture) => Promise<void>): Promise<void> => {
    const fixture = await createFixture();
    try {
      await body(fixture);
    } finally {
      await fixture.cleanup?.();
    }
  };

  return [
    {
      name: 'versions skills monotonically per name, activates pointers, and isolates tenants',
      run: () =>
        withFixture(async ({ skills, ctx, otherTenantCtx }) => {
          const v1 = await skills.registerSkill(ctx, {
            name: 'refund-playbook',
            workKind: 'billing',
            title: 'Refund Playbook',
            instructions: 'Verify receipt before issuing a refund.',
            triggers: ['refund'],
          });
          const v2 = await skills.registerSkill(ctx, {
            name: 'refund-playbook',
            workKind: 'billing',
            title: 'Refund Playbook',
            instructions: 'Verify receipt and check 30-day window before issuing a refund.',
            triggers: ['refund'],
          });
          assert.equal(v1.version, 1);
          assert.equal(v2.version, 2);
          assert.notEqual(v1.id, v2.id);
          assert.notEqual(v1.specHash, v2.specHash);
          assert.deepEqual(
            (await skills.listSkills(ctx, 'refund-playbook')).map((s) => s.version),
            [1, 2]
          );

          const ptr = await skills.setActiveSkill(ctx, { skillVersionId: v2.id, releaseId: 'rel:refund:v2' });
          assert.equal(ptr.skillVersionId, v2.id);
          assert.equal(ptr.releaseId, 'rel:refund:v2');
          assert.equal((await skills.getActiveSkill(ctx, 'refund-playbook'))?.skillVersionId, v2.id);
          assert.deepEqual((await skills.listActiveSkills(ctx)).map((s) => s.id), [v2.id]);

          // Tenant isolation
          assert.equal(await skills.getSkill(otherTenantCtx, v2.id), undefined);
          assert.deepEqual(await skills.listSkills(otherTenantCtx, 'refund-playbook'), []);
          assert.equal(await skills.getActiveSkill(otherTenantCtx, 'refund-playbook'), undefined);
          await assert.rejects(() => skills.setActiveSkill(otherTenantCtx, { skillVersionId: v1.id }));
        }),
    },
  ];
}
