import { levelContractRules, type CompositionRule, type LevelPolicy } from '@neusym/sdk';
import contractJson from '../contract.json' with { type: 'json' };

/**
 * The platform's level policy: what a workspace at each authority level must load. Hosts pass
 * `PLATFORM_LEVEL_RULES` to the planner and `PLATFORM_LEVEL_POLICY` to the engine loader; a
 * workspace built on another policy passes its own.
 */
export const PLATFORM_LEVEL_POLICY: LevelPolicy = contractJson.levels as LevelPolicy;

/** `Z5`-`Z8`: the composition rules that check a workspace against `PLATFORM_LEVEL_POLICY`. */
export const PLATFORM_LEVEL_RULES: readonly CompositionRule[] = levelContractRules(PLATFORM_LEVEL_POLICY);

/** The rules this contract declares in `contract.json` (`rules`), for loaders that read them by package. */
export const CONTRACT_RULES: readonly CompositionRule[] = PLATFORM_LEVEL_RULES;
