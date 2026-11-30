import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  OPERATOR_CONSOLE_CSP,
  renderOperatorConsoleHtml,
  renderOperatorConsoleJs,
} from '../src/index.js';

describe('@neusym/console static operator control plane UI', () => {
  it('renders escaped CSP-safe HTML with zero inline scripts and valid app.js client', () => {
    const html = renderOperatorConsoleHtml({ title: 'Prod <Ops> & "Audit"' });
    assert.ok(html.includes('Prod &lt;Ops&gt; &amp; &quot;Audit&quot;'));
    assert.ok(html.includes('<script src="/console/app.js" defer></script>'));
    assert.ok(!html.includes('onclick='), 'must not contain inline event handlers violating script-src self');
    assert.ok(OPERATOR_CONSOLE_CSP.includes("script-src 'self'"));

    const js = renderOperatorConsoleJs();
    assert.ok(js.includes('/approvals/'));
    assert.ok(js.includes('/operations/sweep-unknown'));
    assert.ok(js.includes('/releases/rollback'));
    assert.ok(js.includes('/budget/kill-switch'));
    assert.ok(js.includes('/audit/verify'));
  });
});
