import {
  ADMISSION_NAME_RE,
  ADMISSION_TOKEN_RE,
  CODE_INVALID_ADMISSION,
  MAX_ADMISSION_DESCRIPTION_CHARS,
  MAX_ADMISSION_TITLE_CHARS,
  type SubmitAdmissionInput,
} from '@neusym/contract-admission';
import { sha256Hex } from '@neusym/sdk';
import type { AdmissionRuntime, GroupPolicy, SourcePolicy } from './types.js';

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/**
 * The record id of a key in a group: one per pair, so a second submission of the same work meets the
 * first in the store (`expectedVersion: 0`) whichever process makes it.
 */
export const admissionIdFor = (group: string, key: string): string => `adm_${sha256Hex(`${group}\u0000${key}`).slice(0, 32)}`;

/** A configured entry by a submitted name: own keys only, so a name such as `constructor` never finds one nobody configured. */
const configured = <T>(entries: Readonly<Record<string, T>>, name: string): T | undefined =>
  Object.hasOwn(entries, name) ? entries[name] : Object.hasOwn(entries, '*') ? entries['*'] : undefined;

/** The group's policy (its own, else `*`'s), or undefined for a group that is not configured. */
export const groupPolicy = (rt: AdmissionRuntime, group: string): GroupPolicy | undefined => configured(rt.groups, group);

/** The source's policy (its own, else `*`'s), or undefined for a source that is not configured. */
export const sourcePolicy = (rt: AdmissionRuntime, source: string): SourcePolicy | undefined => configured(rt.sources, source);

/** Refuses a malformed submission (`INVALID_ADMISSION`); says nothing of whether it is admitted. */
export function checkSubmission(input: SubmitAdmissionInput): void {
  const raw = (input ?? {}) as Partial<Record<keyof SubmitAdmissionInput, unknown>>;
  const bad = (why: string): never => {
    throw codedError(CODE_INVALID_ADMISSION, why);
  };
  if (typeof raw.key !== 'string' || !ADMISSION_TOKEN_RE.test(raw.key)) bad(`key must match ${ADMISSION_TOKEN_RE}.`);
  if (typeof raw.group !== 'string' || !ADMISSION_NAME_RE.test(raw.group)) bad(`group must match ${ADMISSION_NAME_RE}.`);
  if (typeof raw.source !== 'string' || !ADMISSION_NAME_RE.test(raw.source)) bad(`source must match ${ADMISSION_NAME_RE}.`);
  if (raw.parentId !== undefined && (typeof raw.parentId !== 'string' || !/^adm_[0-9a-f]{32}$/.test(raw.parentId))) bad('parentId must be an admission id.');
  if (raw.priority !== undefined && (typeof raw.priority !== 'number' || !Number.isInteger(raw.priority) || raw.priority < 0 || raw.priority > 100)) {
    bad('priority must be an integer from 0 to 100.');
  }
  if (raw.title !== undefined && (typeof raw.title !== 'string' || raw.title.length > MAX_ADMISSION_TITLE_CHARS)) {
    bad(`title must be a string of at most ${MAX_ADMISSION_TITLE_CHARS} characters.`);
  }
  if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > MAX_ADMISSION_DESCRIPTION_CHARS)) {
    bad(`description must be a string of at most ${MAX_ADMISSION_DESCRIPTION_CHARS} characters.`);
  }
  const start = raw.start as Record<string, unknown> | undefined;
  if (start === null || typeof start !== 'object' || Array.isArray(start)) bad('start must be an object.');
  const isObject = (v: unknown): boolean => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (start!.kind === 'plan') {
    const goal = start!.goal as Record<string, unknown> | undefined;
    if (!isObject(goal) || typeof goal!.title !== 'string' || goal!.title.trim().length === 0) bad('start.goal must be an object with a title.');
    if (!isObject(start!.plan)) bad('start.plan must be an object.');
  } else if (start!.kind === 'task') {
    const task = start!.task as Record<string, unknown> | undefined;
    if (!isObject(task) || typeof task!.prompt !== 'string' || task!.prompt.trim().length === 0) bad('start.task must be an object with a prompt.');
    if ((task as { id?: unknown }).id !== undefined) bad('start.task must not name an id: the task is created under the admission id.');
  } else {
    bad('start.kind must be "plan" or "task".');
  }
}
