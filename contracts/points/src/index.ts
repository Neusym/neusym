import type { ExtensionPointContract } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

/**
 * Extension points that no port contract owns yet. Every other point lives in the contract of the
 * port whose kit runs it (for example `action.authorize` in `@neusym/contract-tools`,
 * `memory.admit` in `@neusym/contract-memory`, and `package.install` in `@neusym/contract-supply-chain`).
 */
export const PLATFORM_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];
