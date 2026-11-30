import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const SOLVER_PORT = 'solver@1' as const;
export const SOLVER_SOLVE_TOOL = 'solver.solve' as const;
/**
 * Thrown (not retryable) when a problem is malformed: a constraint or objective names an undeclared
 * variable, a variable is declared twice, a constraint kind is unknown, or a binary constraint has
 * no right-hand side. Such a constraint would otherwise be ignored and the answer would not hold.
 */
export const CODE_INVALID_SOLVER_PROBLEM = 'INVALID_SOLVER_PROBLEM' as const;

export const SOLVER_CONTRACT: PortContract = {
  port: SOLVER_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export interface SolverVariable {
  readonly name: string;
  readonly domain: readonly (number | string | boolean)[];
}

export type SolverConstraint =
  | { readonly kind: 'all_different'; readonly vars: readonly string[] }
  | {
      readonly kind: 'binary';
      readonly left: string;
      readonly op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte';
      readonly rightVar?: string;
      readonly rightValue?: number | string | boolean;
      /** Optional additive offset on right side (`left <op> rightVar + offset`, e.g. precedence scheduling). */
      readonly offset?: number;
    }
  | {
      readonly kind: 'linear_le';
      readonly terms: readonly { readonly var: string; readonly weight: number }[];
      readonly rhs: number;
    }
  | {
      readonly kind: 'resource_capacity';
      readonly assignmentVars: readonly string[];
      readonly demands: readonly number[];
      readonly capacityByBucket: Readonly<Record<string, number>>;
    };

export interface SolverObjective {
  readonly sense: 'minimize' | 'maximize';
  readonly terms: readonly { readonly var: string; readonly weight: number }[];
}

export interface SolveProblemInput {
  readonly variables: readonly SolverVariable[];
  readonly constraints: readonly SolverConstraint[];
  readonly objective?: SolverObjective;
  readonly maxNodes?: number;
}

export interface SolveProblemResult {
  readonly status: 'optimal' | 'feasible' | 'unsatisfiable' | 'limit_exceeded';
  readonly assignment?: Readonly<Record<string, number | string | boolean>>;
  readonly objectiveValue?: number;
  readonly exploredNodes: number;
}

export interface SolverPort {
  solve(ctx: RuntimeContext, input: SolveProblemInput): Promise<SolveProblemResult>;
}

export interface SolverContractFixture {
  solver: SolverPort;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export function buildSolverContractCases(
  createFixture: () => Promise<SolverContractFixture> | SolverContractFixture
): readonly { name: string; run(): Promise<void> }[] {
  return [
    {
      name: 'solves finite-domain CSP with linear objective and reports unsatisfiable systems deterministically',
      async run() {
        const f = await createFixture();
        try {
          const res = await f.solver.solve(f.ctx, {
            variables: [
              { name: 't1', domain: [0, 1, 2, 3] },
              { name: 't2', domain: [0, 1, 2, 3] },
              { name: 't3', domain: [0, 1, 2, 3] },
            ],
            constraints: [
              { kind: 'all_different', vars: ['t1', 't2', 't3'] },
              { kind: 'binary', left: 't2', op: 'gte', rightVar: 't1', offset: 1 },
              {
                kind: 'linear_le',
                terms: [
                  { var: 't1', weight: 1 },
                  { var: 't2', weight: 1 },
                  { var: 't3', weight: 1 },
                ],
                rhs: 5,
              },
            ],
            objective: {
              sense: 'minimize',
              terms: [
                { var: 't1', weight: 2 },
                { var: 't2', weight: 1 },
                { var: 't3', weight: 3 },
              ],
            },
          });
          assert.equal(res.status, 'optimal');
          assert.ok(res.assignment);
          assert.notEqual(res.assignment.t1, res.assignment.t2);
          assert.ok((res.assignment.t2 as number) >= (res.assignment.t1 as number) + 1);

          const unsat = await f.solver.solve(f.ctx, {
            variables: [
              { name: 'x', domain: [1] },
              { name: 'y', domain: [1] },
            ],
            constraints: [{ kind: 'all_different', vars: ['x', 'y'] }],
          });
          assert.equal(unsat.status, 'unsatisfiable');
        } finally {
          await f.cleanup?.();
        }
      },
    },
  ];
}
