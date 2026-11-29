import assert from 'node:assert/strict';
import type { PortContract, RuntimeContext } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

export const BROWSER_AGENT_PORT = 'browser-agent@1' as const;
export const BROWSER_NAVIGATE_TOOL = 'browser.navigate' as const;
export const BROWSER_EXTRACT_TOOL = 'browser.extract' as const;
export const BROWSER_ACT_TOOL = 'browser.act' as const;
export const CODE_BROWSER_DOMAIN_DENIED = 'BROWSER_DOMAIN_DENIED' as const;
/**
 * `act` was not performed: the driver that ran loads no page (the bundled stand-in), so no click,
 * fill or submit happened and no snapshot is returned for it.
 */
export const CODE_BROWSER_ACT_UNSUPPORTED = 'BROWSER_ACT_UNSUPPORTED' as const;

export const BROWSER_AGENT_CONTRACT: PortContract = {
  port: BROWSER_AGENT_PORT,
  kind: 'kit',
  capabilities: contractJson.capabilities,
  description: contractJson.description,
};

export interface BrowserNavigateInput {
  readonly url: string;
}

export interface BrowserExtractInput {
  readonly url: string;
  readonly selector?: string;
}

export interface BrowserActInput {
  readonly url: string;
  readonly action: 'click' | 'fill' | 'submit';
  readonly selector: string;
  readonly value?: string;
}

export interface BrowserPageSnapshot {
  readonly url: string;
  readonly domain: string;
  readonly title: string;
  readonly extractedText: string;
  readonly domBlobSha256: string;
  readonly screenshotBlobSha256?: string;
  /**
   * `true` when the bundled stand-in driver produced the snapshot: no page was loaded, and the
   * title, text and DOM describe the request, not the site. A real driver leaves it out.
   */
  readonly standIn?: true;
  /** Always `true`: web page content is untrusted external data. */
  readonly untrusted: true;
}

export interface BrowserAgentPort {
  navigate(ctx: RuntimeContext, input: BrowserNavigateInput): Promise<BrowserPageSnapshot>;
  extract(ctx: RuntimeContext, input: BrowserExtractInput): Promise<BrowserPageSnapshot>;
  act(ctx: RuntimeContext, input: BrowserActInput): Promise<BrowserPageSnapshot>;
}

export interface BrowserAgentContractFixture {
  browser: BrowserAgentPort;
  ctx: RuntimeContext;
  cleanup?: () => Promise<void> | void;
}

export function buildBrowserAgentContractCases(
  createFixture: () => Promise<BrowserAgentContractFixture> | BrowserAgentContractFixture
): readonly { name: string; run(): Promise<void> }[] {
  return [
    {
      name: 'enforces allowedDomains fail-closed, stores DOM snapshot in blobs@1, and marks output untrusted',
      async run() {
        const f = await createFixture();
        try {
          await assert.rejects(
            f.browser.navigate(f.ctx, { url: 'https://evil.untrusted.invalid/phish' }),
            (err: unknown) => (err as { code?: unknown }).code === CODE_BROWSER_DOMAIN_DENIED
          );
          const snap = await f.browser.extract(f.ctx, {
            url: 'https://portal.example.test/status',
            selector: '#main',
          });
          assert.equal(snap.untrusted, true);
          assert.equal(snap.domain, 'portal.example.test');
          assert.ok(snap.domBlobSha256.length === 64);
        } finally {
          await f.cleanup?.();
        }
      },
    },
  ];
}
