import {
  CHOICE_OPTION_ID_RE,
  CODE_INVALID_CHOICE_REQUEST,
  MAX_CHOICE_DESCRIPTION_CHARS,
  MAX_CHOICE_LABEL_CHARS,
  MAX_CHOICE_OPTIONS,
  MAX_CHOICE_QUESTION_CHARS,
  MIN_CHOICE_OPTIONS,
  type ChoiceOption,
  type RequestChoiceInput,
} from '@neusym/contract-choices';
import { toolRefusal, type ToolRefusal } from '@neusym/contract-tools';
import { MAX_CHOICE_WAIT_MS } from './constants.js';

/**
 * An error in the kit's own words. Its message holds only the caller's own arguments, ids, counts and
 * settings, never text another agent or an outside system wrote, so a tool call it refuses can be
 * corrected and made again without tainting the run (`toolRefusal`).
 */
export function codedError(code: string, message: string): ToolRefusal {
  return toolRefusal(code, message);
}

const invalid = (message: string): Error => codedError(CODE_INVALID_CHOICE_REQUEST, message);

/** A request's fields, checked and trimmed; refuses (`INVALID_CHOICE_REQUEST`) anything malformed. */
export interface ValidRequest {
  readonly question: string;
  readonly options: readonly ChoiceOption[];
  readonly recommendedOptionId: string;
  readonly defaultOptionId?: string;
  readonly waitMs?: number;
  readonly allowedRoles?: readonly string[];
  readonly authorKind: 'system' | 'agent';
}

export function validateRequest(input: RequestChoiceInput): ValidRequest {
  const question = typeof input.question === 'string' ? input.question.trim() : '';
  if (question.length === 0 || question.length > MAX_CHOICE_QUESTION_CHARS) {
    throw invalid(`A choice needs a question of 1 to ${MAX_CHOICE_QUESTION_CHARS} characters.`);
  }
  if (!Array.isArray(input.options) || input.options.length < MIN_CHOICE_OPTIONS || input.options.length > MAX_CHOICE_OPTIONS) {
    throw invalid(`A choice has ${MIN_CHOICE_OPTIONS} to ${MAX_CHOICE_OPTIONS} options.`);
  }
  const seen = new Set<string>();
  const options: ChoiceOption[] = input.options.map((raw, i) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid(`Option ${i} must be an object.`);
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!CHOICE_OPTION_ID_RE.test(id)) throw invalid(`Option ${i} id "${String(raw.id)}" must match ${CHOICE_OPTION_ID_RE}.`);
    if (seen.has(id)) throw invalid(`Option id "${id}" appears twice.`);
    seen.add(id);
    const label = typeof raw.label === 'string' ? raw.label.trim() : '';
    if (label.length === 0 || label.length > MAX_CHOICE_LABEL_CHARS) {
      throw invalid(`Option "${id}" needs a label of 1 to ${MAX_CHOICE_LABEL_CHARS} characters.`);
    }
    if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > MAX_CHOICE_DESCRIPTION_CHARS)) {
      throw invalid(`Option "${id}" description must be a string of at most ${MAX_CHOICE_DESCRIPTION_CHARS} characters.`);
    }
    const description = typeof raw.description === 'string' ? raw.description.trim() : undefined;
    return { id, label, ...(description ? { description } : {}) };
  });
  const recommendedOptionId = typeof input.recommendedOptionId === 'string' ? input.recommendedOptionId.trim() : '';
  if (!seen.has(recommendedOptionId)) throw invalid(`The recommended option "${String(input.recommendedOptionId)}" is not one of the options.`);
  let defaultOptionId: string | undefined;
  if (input.defaultOptionId !== undefined) {
    defaultOptionId = typeof input.defaultOptionId === 'string' ? input.defaultOptionId.trim() : '';
    if (!seen.has(defaultOptionId)) throw invalid(`The default option "${String(input.defaultOptionId)}" is not one of the options.`);
  }
  if (
    input.waitMs !== undefined &&
    (typeof input.waitMs !== 'number' || !Number.isInteger(input.waitMs) || input.waitMs < 1 || input.waitMs > MAX_CHOICE_WAIT_MS)
  ) {
    throw invalid(`waitMs must be an integer from 1 to ${MAX_CHOICE_WAIT_MS}.`);
  }
  let allowedRoles: string[] | undefined;
  if (input.allowedRoles !== undefined) {
    if (!Array.isArray(input.allowedRoles) || input.allowedRoles.some((r) => typeof r !== 'string' || r.trim().length === 0)) {
      throw invalid('allowedRoles must be an array of non-empty role names.');
    }
    allowedRoles = [...new Set(input.allowedRoles.map((r) => r.trim()))];
  }
  if (input.authorKind !== undefined && input.authorKind !== 'system' && input.authorKind !== 'agent') {
    throw invalid('authorKind must be "system" or "agent".');
  }
  return {
    question,
    options,
    recommendedOptionId,
    ...(defaultOptionId !== undefined ? { defaultOptionId } : {}),
    ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
    ...(allowedRoles !== undefined && allowedRoles.length > 0 ? { allowedRoles } : {}),
    authorKind: input.authorKind ?? 'system',
  };
}
