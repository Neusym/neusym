import type {
  EvalCostComparison,
  EvalExpectation,
  EvalOutcome,
  EvalScorerResult,
} from '@neusym/contract-evals';
import { spentModelUsageOf, stripJsonCodeFence, type ModelDriver } from '@neusym/contract-model';
import type { RuntimeContext } from '@neusym/sdk';
import { validateJsonValue } from '@neusym/sdk';

const DEFAULT_OVERLAP_THRESHOLD = 0.7;
const DEFAULT_JUDGE_THRESHOLD = 0.85;

const JUDGE_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    pass: { type: 'boolean' },
    score: { type: 'number', minimum: 0, maximum: 1 },
    rationale: { type: 'string' },
  },
  required: ['pass', 'score', 'rationale'],
  additionalProperties: false,
};

function roundNum(n: number, decimals = 6): number {
  const scale = 10 ** decimals;
  return Math.round(n * scale) / scale;
}

function normalizeWhitespace(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function tokenizeWords(text: string): string[] {
  const matches = normalizeWhitespace(text).match(/[a-z0-9]+/g);
  return matches ?? [];
}

function clampUnit(value: number, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

export function scoreExact(answer: string, expect: EvalExpectation): EvalScorerResult {
  const threshold = clampUnit(expect.scorer?.minScore ?? 1, 1);
  const reference = expect.correction;
  if (!reference || reference.trim().length === 0) {
    return {
      kind: 'exact',
      passed: false,
      score: 0,
      threshold,
      rationale: 'No expected correction text provided for exact scorer.',
    };
  }
  const normAnswer = normalizeWhitespace(answer);
  const normRef = normalizeWhitespace(reference);
  const exact = normAnswer === normRef;
  const contained = !exact && normAnswer.includes(normRef);
  const score = exact ? 1 : contained ? 0.5 : 0;
  const passed = score >= threshold;
  return {
    kind: 'exact',
    passed,
    score,
    threshold,
    rationale: exact
      ? 'Answer matches the expected correction exactly.'
      : contained
        ? `Answer contains the expected correction text (score ${score}, threshold ${threshold}).`
        : 'Answer does not match the expected correction text.',
  };
}

export function scoreTokenOverlap(answer: string, expect: EvalExpectation): EvalScorerResult {
  const threshold = clampUnit(expect.scorer?.minScore ?? DEFAULT_OVERLAP_THRESHOLD, DEFAULT_OVERLAP_THRESHOLD);
  const reference = expect.correction;
  if (!reference || reference.trim().length === 0) {
    return {
      kind: 'token-overlap',
      passed: false,
      score: 0,
      threshold,
      rationale: 'No expected correction text provided for token-overlap scorer.',
    };
  }
  const refTokens = new Set(tokenizeWords(reference));
  const ansTokens = new Set(tokenizeWords(answer));
  if (refTokens.size === 0) {
    const fallback = scoreExact(answer, expect);
    return { ...fallback, kind: 'token-overlap' };
  }
  let overlap = 0;
  for (const tok of refTokens) {
    if (ansTokens.has(tok)) overlap++;
  }
  const recall = overlap / refTokens.size;
  const precision = ansTokens.size > 0 ? overlap / ansTokens.size : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  // Weight recall higher so brief clarifications around the correction still score accurately,
  // while penalizing keyword-stuffed or off-topic answers through F1.
  const score = roundNum(0.6 * recall + 0.4 * f1, 3);
  const passed = score >= threshold;
  return {
    kind: 'token-overlap',
    passed,
    score,
    threshold,
    rationale: `Matched ${overlap}/${refTokens.size} reference token(s) (score ${score}, threshold ${threshold}).`,
  };
}

export function scoreRule(answer: string, expect: EvalExpectation): EvalScorerResult {
  const spec = expect.scorer;
  const threshold = clampUnit(spec?.minScore ?? 1, 1);
  const lower = answer.toLowerCase();

  const forbidden = (spec?.forbiddenConcepts ?? []).filter((c) => c.trim().length > 0);
  const matchedForbidden = forbidden.filter((c) => lower.includes(c.trim().toLowerCase()));
  if (matchedForbidden.length > 0) {
    return {
      kind: 'rule',
      passed: false,
      score: 0,
      threshold,
      rationale: `Answer includes forbidden concept(s): ${matchedForbidden.join(', ')}.`,
    };
  }

  const required = (spec?.requiredConcepts ?? []).filter((c) => c.trim().length > 0);
  if (required.length > 0) {
    const missing = required.filter((c) => !lower.includes(c.trim().toLowerCase()));
    const matched = required.length - missing.length;
    const score = roundNum(matched / required.length, 3);
    const passed = score >= threshold;
    return {
      kind: 'rule',
      passed,
      score,
      threshold,
      rationale: passed
        ? `Matched ${matched}/${required.length} required concept(s) (score ${score}, threshold ${threshold}).`
        : `Missing required concept(s): ${missing.join(', ')} (score ${score} < ${threshold}).`,
    };
  }

  if (expect.correction && expect.correction.trim().length > 0) {
    const overlap = scoreTokenOverlap(answer, {
      ...expect,
      scorer: { kind: 'token-overlap', minScore: spec?.minScore ?? DEFAULT_OVERLAP_THRESHOLD },
    });
    return { ...overlap, kind: 'rule' };
  }

  return {
    kind: 'rule',
    passed: true,
    score: 1,
    threshold,
    rationale: 'No forbidden concepts present and all configured rule checks satisfied.',
  };
}

export interface ModelJudgeInput {
  readonly prompt: string;
  readonly answer: string;
  readonly expect: EvalExpectation;
}

export async function scoreWithModelJudge(
  ctx: RuntimeContext,
  model: ModelDriver,
  input: ModelJudgeInput
): Promise<EvalScorerResult> {
  const spec = input.expect.scorer;
  const threshold = clampUnit(spec?.minScore ?? DEFAULT_JUDGE_THRESHOLD, DEFAULT_JUDGE_THRESHOLD);
  const instructions = [
    'You are an objective evaluation grader. Judge whether the candidate answer satisfies the task prompt, rubric, and reference correction.',
    'Respond strictly with JSON matching {"pass": boolean, "score": number in [0,1], "rationale": string}.',
  ].join('\n');

  const userLines = [
    `Task prompt:\n${input.prompt}`,
    ...(input.expect.correction !== undefined ? [`Reference correction:\n${input.expect.correction}`] : []),
    ...(input.expect.rubric !== undefined ? [`Rubric:\n${input.expect.rubric}`] : []),
    `Candidate answer:\n${input.answer}`,
  ];

  let spentUsd: number | undefined;
  try {
    const response = await model.propose(
      {
        ...(spec?.judgeModel !== undefined ? { model: spec.judgeModel } : {}),
        messages: [
          { role: 'system', content: instructions },
          { role: 'user', content: userLines.join('\n\n') },
        ],
        responseSchema: JUDGE_RESPONSE_SCHEMA,
      },
      ctx
    );
    // review #92: the call was paid for; any result below, even a parse failure, carries its cost.
    spentUsd = response.usage.costUsd;
    let candidate = response.structured;
    if (candidate === undefined && response.text && response.text.trim().length > 0) {
      candidate = JSON.parse(stripJsonCodeFence(response.text));
    }
    const schemaErrors =
      candidate === undefined
        ? ['Judge returned no JSON output.']
        : validateJsonValue(JUDGE_RESPONSE_SCHEMA, candidate);
    if (schemaErrors.length > 0) {
      return {
        kind: 'model-judge',
        passed: false,
        score: 0,
        threshold,
        rationale: `Model judge returned invalid schema: ${schemaErrors.join(' ')}`,
        judgeCostUsd: response.usage.costUsd,
      };
    }
    const parsed = candidate as { pass: boolean; score: number; rationale: string };
    const score = clampUnit(parsed.score, 0);
    const passed = parsed.pass === true && score >= threshold;
    return {
      kind: 'model-judge',
      passed,
      score: roundNum(score, 3),
      threshold,
      rationale: parsed.rationale,
      judgeCostUsd: response.usage.costUsd,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const effectiveCost = spentUsd ?? spentModelUsageOf(err)?.costUsd;
    return {
      kind: 'model-judge',
      passed: false,
      score: 0,
      threshold,
      rationale: `Model judge failed: ${detail}`,
      ...(effectiveCost !== undefined ? { judgeCostUsd: effectiveCost } : {}),
    };
  }
}

export async function evaluateAnswerScorer(
  ctx: RuntimeContext,
  input: ModelJudgeInput,
  model?: ModelDriver
): Promise<EvalScorerResult | undefined> {
  const spec = input.expect.scorer;
  if (!spec) {
    if (input.expect.correction !== undefined && input.expect.correction.trim().length > 0) {
      return scoreTokenOverlap(input.answer, input.expect);
    }
    return undefined;
  }
  switch (spec.kind) {
    case 'exact':
      return scoreExact(input.answer, input.expect);
    case 'token-overlap':
      return scoreTokenOverlap(input.answer, input.expect);
    case 'rule':
      return scoreRule(input.answer, input.expect);
    case 'model-judge': {
      const threshold = clampUnit(spec.minScore ?? DEFAULT_JUDGE_THRESHOLD, DEFAULT_JUDGE_THRESHOLD);
      if (!model) {
        return {
          kind: 'model-judge',
          passed: false,
          score: 0,
          threshold,
          rationale: 'No model@1 driver available to run model-judge scorer.',
          skipped: 'no_model',
        };
      }
      return scoreWithModelJudge(ctx, model, input);
    }
  }
}

export function compareEvalCosts(
  baselines: readonly EvalOutcome[],
  candidates: readonly EvalOutcome[],
  ratioThreshold = 1.2
): EvalCostComparison {
  const sumMetrics = (items: readonly EvalOutcome[]) => {
    let costUsd = 0;
    let tokens = 0;
    let steps = 0;
    for (const item of items) {
      costUsd += item.costUsd ?? 0;
      tokens += (item.inputTokens ?? 0) + (item.outputTokens ?? 0);
      steps += item.steps ?? 0;
    }
    return {
      costUsd: items.length > 0 ? costUsd / items.length : 0,
      tokens: items.length > 0 ? tokens / items.length : 0,
      steps: items.length > 0 ? steps / items.length : 0,
    };
  };

  // review #91: "same-success" cost: compare only outcomes that completed on both sides, so a run
  // that failed cheaply (or expensively) never moves the averages.
  const baseOk = baselines.filter((o) => o.status === 'completed');
  const candOk = candidates.filter((o) => o.status === 'completed');
  const comparable = baseOk.length > 0 && candOk.length > 0;
  const base = sumMetrics(comparable ? baseOk : []);
  const cand = sumMetrics(comparable ? candOk : []);
  // A baseline that recorded no cost is unknown, not $0: it never makes a candidate "more expensive".
  // Neither does a $0 baseline: a model without pricing records 0, so it cannot be told from free
  // (review #91). Token and step growth still compare.
  const baseCostKnown = comparable && baseOk.every((o) => o.costUsd !== undefined) && base.costUsd > 0;
  const costDeltaUsd = roundNum(cand.costUsd - base.costUsd, 9);
  const tokenDelta = roundNum(cand.tokens - base.tokens, 3);
  const stepDelta = roundNum(cand.steps - base.steps, 3);
  const costRatio = base.costUsd > 0 ? roundNum(cand.costUsd / base.costUsd, 4) : undefined;
  const tokenRatio = base.tokens > 0 ? roundNum(cand.tokens / base.tokens, 4) : undefined;

  const reasons: string[] = [];
  if (!baseCostKnown) {
    // nothing to say about cost
  } else if (costRatio !== undefined && costRatio >= ratioThreshold) {
    reasons.push(
      `Average cost increased ${costRatio}x ($${roundNum(base.costUsd, 6)} -> $${roundNum(cand.costUsd, 6)}, threshold ${ratioThreshold}x).`
    );
  }
  if (base.tokens > 0 && tokenRatio !== undefined && tokenRatio >= ratioThreshold) {
    reasons.push(
      `Average tokens increased ${tokenRatio}x (${roundNum(base.tokens, 1)} -> ${roundNum(cand.tokens, 1)}, threshold ${ratioThreshold}x).`
    );
  }
  if (
    base.steps > 0 &&
    cand.steps > base.steps &&
    cand.steps / base.steps >= ratioThreshold &&
    cand.costUsd >= base.costUsd &&
    cand.tokens >= base.tokens &&
    (cand.costUsd > 0 || cand.tokens > 0)
  ) {
    reasons.push(
      `Average steps increased (${roundNum(base.steps, 2)} -> ${roundNum(cand.steps, 2)}) with higher/equal spend.`
    );
  }

  return {
    baselineCostUsd: roundNum(base.costUsd, 9),
    candidateCostUsd: roundNum(cand.costUsd, 9),
    costDeltaUsd,
    ...(costRatio !== undefined ? { costRatio } : {}),
    baselineTokens: roundNum(base.tokens, 3),
    candidateTokens: roundNum(cand.tokens, 3),
    tokenDelta,
    ...(tokenRatio !== undefined ? { tokenRatio } : {}),
    baselineSteps: roundNum(base.steps, 3),
    candidateSteps: roundNum(cand.steps, 3),
    stepDelta,
    moreExpensive: reasons.length > 0,
    reasons,
  };
}
