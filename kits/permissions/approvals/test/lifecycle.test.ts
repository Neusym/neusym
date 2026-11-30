import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyAudienceWriteRule,
  DEFAULT_APPROVAL_EXPIRY_MS,
  DEFAULT_APPROVAL_REMINDER_MS,
  evaluateApprovalTtl,
} from '../src/index.js';

describe('@neusym/kit-approvals TTL lifecycle and audience write-rule module', () => {
  it('evaluates pending approval states across active, 48h reminder, and 72h expiry windows', () => {
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    const record = {
      status: 'pending' as const,
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    assert.equal(
      evaluateApprovalTtl(record, baseMs + 10_000, { defaultExpiryMs: DEFAULT_APPROVAL_EXPIRY_MS }),
      'active'
    );
    assert.equal(
      evaluateApprovalTtl(record, baseMs + DEFAULT_APPROVAL_REMINDER_MS, {
        defaultExpiryMs: DEFAULT_APPROVAL_EXPIRY_MS,
      }),
      'remind'
    );
    assert.equal(
      evaluateApprovalTtl(record, baseMs + DEFAULT_APPROVAL_EXPIRY_MS, {
        defaultExpiryMs: DEFAULT_APPROVAL_EXPIRY_MS,
      }),
      'expired'
    );
    assert.equal(
      evaluateApprovalTtl({ ...record, expiresAtMs: baseMs + 5_000 }, baseMs + 5_000),
      'expired'
    );
  });

  it('enforces audience write classification: shared channels require approval, verified owner/private allow', () => {
    assert.equal(classifyAudienceWriteRule({ channel: 'chat', isOwnerTarget: true }), 'allow');
    assert.equal(classifyAudienceWriteRule({ channel: 'dm', gatewayVerifiedPrivate: true }), 'allow');
    assert.equal(classifyAudienceWriteRule({ channel: 'public-thread', target: 'issue#12' }), 'require_approval');
    assert.equal(
      classifyAudienceWriteRule({ channel: 'dm', gatewayVerifiedPrivate: false }),
      'require_approval'
    );
  });
});
