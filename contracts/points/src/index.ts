import type { ExtensionPointContract } from '@nsym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

/**
 * Extension points that no port contract owns yet. Every other point lives in the contract of the
 * port whose kit runs it (for example `action.authorize` in `@nsym/contract-tools`,
 * `memory.admit` in `@nsym/contract-memory`, and `package.install` in `@nsym/contract-supply-chain`).
 */
export const PLATFORM_POINTS: readonly ExtensionPointContract[] =
  contractJson.points as readonly ExtensionPointContract[];
