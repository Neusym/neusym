import type { KitManifest } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const CHOICES_KIT: KitManifest = kitJson as KitManifest;

export const CHOICES_COLLECTION = 'choices' as const;
/** The id of the scheduler@1 timer that settles a request when its wait passes: this prefix plus its id. */
export const CHOICE_WAIT_TIMER_PREFIX = 'choice-wait:';
/** The longest wait a request may name: a year. */
export const MAX_CHOICE_WAIT_MS = 31_536_000_000;
