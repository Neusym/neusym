import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const REASONER_PORT = 'reasoner@1' as const;
export const REASONER_DERIVE_TOOL = 'reasoner.derive' as const;
export const CODE_UNSTRATIFIABLE_RULES = 'UNSTRATIFIABLE_RULES' as const;
/** Thrown (not retryable) when `facts`, `rules` or a rule body is larger than the provider accepts. */
export const CODE_REASONER_INPUT_TOO_LARGE = 'REASONER_INPUT_TOO_LARGE' as const;

export const REASONER_CONTRACT: PortContract = {
  port: REASONER_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export type DatalogTerm = string | number | boolean;

export interface DatalogAtom {
  readonly predicate: string;
  /** Arguments: strings starting with `?` are logic variables (e.g. `"?x"`), all others are constants. */
  readonly args: readonly DatalogTerm[];
}

export interface DatalogBodyLiteral extends DatalogAtom {
  readonly negated?: boolean;
}

export interface DatalogRule {
  readonly id: string;
  readonly head: DatalogAtom;
  readonly body: readonly DatalogBodyLiteral[];
}

export interface ProofStep {
  readonly fact: DatalogAtom;
  readonly ruleId: string;
  readonly bindings: Readonly<Record<string, DatalogTerm>>;
  readonly premises: readonly DatalogAtom[];
}

export interface DeriveFactsInput {
  readonly facts: readonly DatalogAtom[];
  readonly rules: readonly DatalogRule[];
  /** Optional goal query pattern (constants + `?var` wildcards) to filter matched derived/base facts. */
  readonly query?: DatalogAtom;
  /** Evaluation rounds allowed per stratum; the round that finds nothing new counts. */
  readonly maxIterations?: number;
}

export interface DeriveFactsResult {
  readonly derivedFacts: readonly DatalogAtom[];
  readonly matchedQueryFacts: readonly DatalogAtom[];
  readonly proofTrace: readonly ProofStep[];
  readonly iterations: number;
  /**
   * `false` when a stratum used up `maxIterations` while still deriving facts, or evaluation hit
   * the provider's work limit (see `stoppedBy`). Evaluation then
   * stops there: every returned fact is still sound (it has a proof), but the result is
   * incomplete, and no rule of a higher stratum ran, since its negation would read incomplete facts.
   */
  readonly converged: boolean;
  /**
   * Why evaluation stopped early, present only when `converged` is `false`: `max_iterations`, or
   * `work_limit` when the provider's bound on join work or derived facts was reached.
   */
  readonly stoppedBy?: 'max_iterations' | 'work_limit';
}

export interface ReasonerPort {
  derive(ctx: RuntimeContext, input: DeriveFactsInput): Promise<DeriveFactsResult>;
}

export interface ReasonerContractFixture {
  reasoner: ReasonerPort;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export function buildReasonerContractCases(
  createFixture: () => Promise<ReasonerContractFixture> | ReasonerContractFixture
): readonly { name: string; run(): Promise<void> }[] {
  return [
    {
      name: 'derives transitive closure with stratified negation and emits verifiable proof traces',
      async run() {
        const f = await createFixture();
        try {
          const res = await f.reasoner.derive(f.ctx, {
            facts: [
              { predicate: 'depends_on', args: ['svc-api', 'svc-auth'] },
              { predicate: 'depends_on', args: ['svc-auth', 'db-users'] },
              { predicate: 'exempt', args: ['svc-internal'] },
            ],
            rules: [
              {
                id: 'r-base',
                head: { predicate: 'impacts', args: ['?b', '?a'] },
                body: [{ predicate: 'depends_on', args: ['?a', '?b'] }],
              },
              {
                id: 'r-trans',
                head: { predicate: 'impacts', args: ['?c', '?a'] },
                body: [
                  { predicate: 'impacts', args: ['?c', '?b'] },
                  { predicate: 'depends_on', args: ['?a', '?b'] },
                ],
              },
              {
                id: 'r-alert',
                head: { predicate: 'requires_gate', args: ['?target'] },
                body: [
                  { predicate: 'impacts', args: ['db-users', '?target'] },
                  { predicate: 'exempt', args: ['?target'], negated: true },
                ],
              },
            ],
            query: { predicate: 'requires_gate', args: ['?who'] },
          });
          assert.equal(res.matchedQueryFacts.length, 2);
          assert.deepEqual(
            res.matchedQueryFacts.map((a) => a.args[0]).sort(),
            ['svc-api', 'svc-auth']
          );
          assert.ok(res.proofTrace.some((p) => p.ruleId === 'r-trans'));
        } finally {
          await f.cleanup?.();
        }
      },
    },
  ];
}
