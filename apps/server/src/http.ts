import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

// The HTTP plumbing every route shares: the error a route throws and how a port's error becomes one,
// reading a body, and writing a response with the headers every response carries.

export const RESPONSE_TAKEN = Symbol('neusym.server.response-taken');

/**
 * Sent with every response. The CSP lets nothing load or run and nothing frame the page, so an artifact
 * a browser renders inline stays inert; the HTML snapshot sends its own, allowing inline styles.
 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
});

export function sha256Buf(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

export function safeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buf(a), sha256Buf(b));
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function parseJsonBody(raw: string): Record<string, unknown> {
  if (raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'INVALID_JSON', 'Request body must be a JSON object.');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON.');
  }
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
  });
  res.end(payload);
}

export function sendBytes(
  res: ServerResponse,
  status: number,
  body: Uint8Array,
  contentType: string,
  extraHeaders?: Readonly<Record<string, string>>
): void {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': contentType,
    'content-length': buf.length,
    ...(extraHeaders ?? {}),
  });
  res.end(buf);
}

export function parseBoundedIntParam(
  raw: string | null,
  name: string,
  min: number,
  max: number
): number | undefined {
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, 'INVALID_URL', `Query parameter "${name}" must be an integer between ${min} and ${max}.`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new HttpError(400, 'INVALID_URL', `Query parameter "${name}" must be an integer between ${min} and ${max}.`);
  }
  return n;
}

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0];
  return typeof v === 'string' ? v : undefined;
}

/** @internal Maps an error thrown by a port to the HTTP error the client sees (exported for tests). */
export function mapDomainError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : 'INTERNAL_ERROR';
  const msg = err instanceof Error ? err.message : String(err);

  switch (code) {
    case 'IDENTITY_PROVIDER_UNAVAILABLE':
      return new HttpError(503, code, 'Identity provider is temporarily unavailable.');
    case 'A2A_INBOUND_DISABLED':
    case 'ARBITER_MISMATCH':
    case 'DELEGATION_DENIED':
    case 'PLAN_TRIAL_DENIED':
    case 'SELF_APPROVAL_FORBIDDEN':
    case 'CHOICE_SELF_ANSWER_FORBIDDEN':
    case 'CHOICE_ROLE_FORBIDDEN':
    case 'STANDING_SEAL_REQUIRED':
    case 'TARGET_STATE_READ_DENIED':
    case 'SIGNAL_KIND_RESERVED':
    case 'TASK_ACTOR_MISMATCH':
    case 'WORKER_ROLE_NOT_CREATABLE':
      return new HttpError(403, code, msg);
    case 'A2A_EXCHANGE_NOT_FOUND':
    case 'A2A_TASK_NOT_FOUND':
    case 'ADMISSION_NOT_FOUND':
    case 'APPROVAL_NOT_FOUND':
    case 'CHOICE_NOT_FOUND':
    case 'DEFECT_NOT_DEFINED':
    case 'DISPUTE_NOT_FOUND':
    case 'PARENT_TASK_NOT_FOUND':
    case 'PLAN_NOT_FOUND':
    case 'EVAL_RUN_NOT_FOUND':
    case 'GOAL_NOT_FOUND':
    case 'MEMORY_CLAIM_NOT_FOUND':
    case 'OPERATION_NOT_FOUND':
    case 'PROPOSAL_NOT_FOUND':
    case 'RELEASE_NOT_FOUND':
    case 'SAGA_NOT_FOUND':
    case 'TASK_NOT_FOUND':
    case 'TRIAL_TARGET_NOT_FOUND':
      return new HttpError(404, code, msg);
    case 'A2A_BUDGET_BLOCKED':
    case 'A2A_CARD_HASH_MISMATCH':
    case 'APPROVAL_STALE':
    case 'APPROVAL_TARGET_STATE_CHANGED':
    case 'TARGET_STATE_ARGS_REDACTED':
    case 'APPROVAL_NOT_PENDING':
    case 'ADMISSION_NOT_WAITING':
    case 'CHOICE_NOT_PENDING':
    case 'APPROVAL_EXPIRED':
    case 'BUDGET_DURATION_EXCEEDED':
    case 'CANARY_APPROVAL_REQUIRED':
    case 'CANARY_NOT_ACTIVE':
    case 'CAS_CONFLICT':
    case 'DISPUTE_ALREADY_RESOLVED':
    case 'EVAL_GATE_REQUIRED':
    case 'EVAL_SUITE_HELD_OUT_IMMUTABLE':
    case 'EVAL_SUITE_IS_TRIAL':
    case 'EVAL_SUITE_LOCKED':
    case 'EVAL_SUITE_NOT_TRIAL':
    case 'MAX_SUBTASKS_EXCEEDED':
    case 'OPERATION_ALREADY_TERMINAL':
    case 'GOAL_CANCELLED':
    case 'PLAN_ALREADY_EXISTS':
    case 'PLAN_BUDGET_LIMIT_EXCEEDED':
    case 'PLAN_CLOSED':
    case 'PLAN_MANDATORY_STEP_DROPPED':
    case 'PLAN_SPLIT_RULE_VIOLATION':
    case 'PLAN_STALE_GOAL_REVISION':
    case 'PROPOSAL_CLAIM_LOST':
    case 'PROPOSAL_CLOSED':
    case 'PROPOSAL_RELEASE_REVOKED':
    case 'PROPOSAL_SUPERSEDED':
    case 'RELEASE_GATE_BLOCKED':
    case 'RELEASE_GATE_REQUIRED':
    case 'RESTORE_MODE_BLOCKED':
    case 'REVIEW_ALREADY_SETTLED':
    case 'SAGA_ALREADY_COMPLETED':
    case 'SAGA_BUDGET_BLOCKED':
    case 'SAGA_NOT_ACTIVE':
    case 'SAGA_STEP_LIMIT':
    case 'ROLLBACK_TARGET_INELIGIBLE':
    case 'SCOPE_ID_IN_USE':
    case 'SCOPE_REVOKED':
    case 'SIGNAL_RESOLUTION_MISMATCH':
    case 'AUDIT_CHAIN_INVALID':
      return new HttpError(409, code, msg);
    case 'CAPTURE_NOT_ALLOWED':
    case 'EVAL_AGENT_DEF_MISMATCH':
    case 'EVAL_CAPTURE_NOT_ALLOWED':
    case 'EVAL_TRIAL_BUDGET_REQUIRED':
    case 'EVAL_TRIAL_EVIDENCE_UNAVAILABLE':
    case 'EVAL_TRIAL_NOT_CAPTURABLE':
    case 'ARBITER_REQUIRED':
    case 'INVALID_DECISION':
    case 'INVALID_DELEGATION_BATCH':
    case 'INVALID_DISPUTE':
    case 'INVALID_DISPUTE_CHOICE':
    case 'INVALID_APPROVAL_REQUEST':
    case 'INVALID_ADMISSION':
    case 'INVALID_CHOICE_REQUEST':
    case 'INVALID_GOAL':
    case 'CHOICE_OPTION_UNKNOWN':
    case 'INVALID_EVENT_ROUTE':
    case 'INVALID_MODEL_ROUTE':
    case 'INVALID_SIGNAL':
    case 'INVALID_PLAN':
    case 'INVALID_PLAN_CYCLE':
    case 'INVALID_PLAN_DEPENDENCY':
    case 'INVALID_PROCEDURE_INPUT':
    case 'INVALID_RECONCILE_STATUS':
    case 'INVALID_RULE_TABLE':
    case 'INVALID_SKILL':
    case 'INVALID_STEP_CONDITION':
    case 'INVALID_STEP_REFERENCE':
    case 'INVALID_STEP_RETRY':
    case 'WORKING_STATE_INVALID':
    case 'INVALID_TASK_INPUT':
    case 'PLAN_PROCEDURE_INPUT_FORBIDDEN':
    case 'STEP_REFERENCE_UNRESOLVED':
    case 'PROPOSAL_CAPTURE_NOT_ALLOWED':
    case 'PROPOSAL_DRAFT_CONTAINS_SECRET':
    case 'PROPOSAL_DRAFT_INVALID':
    case 'PROPOSAL_DRAFT_TOO_LONG':
    case 'PROPOSAL_DRAFT_TRUNCATED':
    case 'PROPOSAL_DRAFT_UNCHANGED':
    case 'PROPOSAL_EXECUTOR_UNSUPPORTED':
    case 'PROPOSAL_HELD_OUT_SUITE_REQUIRED':
    case 'PROPOSAL_INPUT_TOO_LARGE':
    case 'PROPOSAL_MODE_NOT_LIVE':
    case 'PROPOSAL_NO_ACTIVE_DEFINITION':
    case 'PROPOSAL_NO_CORRECTIONS':
    case 'PROPOSAL_TARGET_UNSUPPORTED':
    case 'A2A_INVALID_REQUEST':
    case 'A2A_PEER_UNKNOWN':
    case 'SAGA_INVALID':
    case 'STANDING_SEAL_COMMIT_FORBIDDEN':
      return new HttpError(400, code, msg);
    default:
      // review #26: only the domain codes above reach the client. Anything else, such as a Node
      // ENOENT/EACCES or a SQLite error, is an internal failure whose message may carry paths or
      // internals, so it is never echoed.
      return new HttpError(500, 'INTERNAL_ERROR', 'Internal server error.');
  }
}
