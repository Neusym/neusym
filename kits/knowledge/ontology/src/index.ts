import { EXECUTOR_POINTS, type ContextBuildInput } from '@neusym/contract-executor';
import { MEMORY_POINTS, type MemoryAdmitInput } from '@neusym/contract-memory';
import type { ContextItem, KitDefinition, KitManifest, RuntimeContext } from '@neusym/sdk';
import kitJson from '../kit.json' with { type: 'json' };

export const ONTOLOGY_KIT: KitManifest = kitJson as KitManifest;

export type OntologyFieldType = 'string' | 'number' | 'boolean' | 'object' | 'array';

export interface OntologyTermConfig {
  readonly canonical: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
  readonly requiredFields?: readonly string[];
  readonly allowedStatuses?: readonly string[];
  readonly fieldTypes?: Readonly<Record<string, OntologyFieldType>>;
  readonly allowedRelations?: readonly string[];
}

function matchesOntologyFieldType(expected: OntologyFieldType, value: unknown): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
}

export const ontologyKit: KitDefinition = {
  manifest: ONTOLOGY_KIT,
  contracts: {
    points: [...EXECUTOR_POINTS, ...MEMORY_POINTS],
  },
  create(_handles, config) {
    const strictEntityTypes = config.strictEntityTypes as boolean;
    const terms = (config.terms ?? []) as readonly OntologyTermConfig[];

    const byName = new Map<string, OntologyTermConfig>();
    for (const term of terms) {
      byName.set(term.canonical.toLowerCase(), term);
      for (const alias of term.aliases ?? []) {
        byName.set(alias.toLowerCase(), term);
      }
    }

    return {
      guards: {
        'ontology-check': (_evalCtx, input: MemoryAdmitInput) => {
          if (terms.length === 0) return { decision: 'abstain' };
          const content = input?.content;
          if (!content || typeof content !== 'object' || Array.isArray(content)) {
            // review #81: under strict typing a fact must be content that can declare its type.
            // Episodes and preferences are free-form by nature and pass.
            if (strictEntityTypes && (input?.kind ?? 'fact') === 'fact') {
              return {
                decision: 'deny',
                code: 'ONTOLOGY_MISSING_TERM',
                reason: `Fact claim "${input?.claimId}" must be an object declaring an ontology entityType or term.`,
              };
            }
            return { decision: 'abstain' };
          }
          const rec = content as Record<string, unknown>;
          const rawType =
            typeof rec.entityType === 'string' && rec.entityType.trim().length > 0
              ? rec.entityType.trim()
              : typeof rec.term === 'string' && rec.term.trim().length > 0
                ? rec.term.trim()
                : undefined;

          if (rawType === undefined) {
            // Strict typing applies to facts, structured or not. Episodes and preferences are
            // free-form records (feedback episodes, consolidated summaries, style notes) whatever
            // their shape; one that declares a term is still checked against it below.
            if (strictEntityTypes && (input.kind ?? 'fact') === 'fact') {
              return {
                decision: 'deny',
                code: 'ONTOLOGY_MISSING_TERM',
                reason: `Memory claim "${input.claimId}" must declare an ontology entityType or term.`,
              };
            }
            return { decision: 'abstain' };
          }

          const matched = byName.get(rawType.toLowerCase());
          if (!matched) {
            if (strictEntityTypes) {
              return {
                decision: 'deny',
                code: 'ONTOLOGY_UNKNOWN_TERM',
                reason: `Term "${rawType}" is not defined in the workspace ontology.`,
              };
            }
            return { decision: 'abstain' };
          }

          for (const reqField of matched.requiredFields ?? []) {
            const val = Object.hasOwn(rec, reqField) ? rec[reqField] : undefined;
            if (val === undefined || val === null || (typeof val === 'string' && val.trim().length === 0)) {
              return {
                decision: 'deny',
                code: 'ONTOLOGY_MISSING_FIELD',
                reason: `Ontology term "${matched.canonical}" requires field "${reqField}".`,
              };
            }
          }

          if (matched.fieldTypes) {
            for (const [field, expectedType] of Object.entries(matched.fieldTypes)) {
              if (!Object.hasOwn(rec, field) || rec[field] === undefined) continue;
              if (!matchesOntologyFieldType(expectedType, rec[field])) {
                return {
                  decision: 'deny',
                  code: 'ONTOLOGY_INVALID_FIELD_TYPE',
                  reason: `Ontology term "${matched.canonical}" expects field "${field}" to be "${expectedType}".`,
                };
              }
            }
          }

          if (
            matched.allowedStatuses &&
            matched.allowedStatuses.length > 0 &&
            Object.hasOwn(rec, 'status') &&
            rec.status !== undefined &&
            (typeof rec.status !== 'string' || !matched.allowedStatuses.includes(rec.status))
          ) {
            return {
              decision: 'deny',
              code: 'ONTOLOGY_INVALID_STATUS',
              reason: `Status ${JSON.stringify(rec.status)} is not allowed for ontology term "${matched.canonical}" (allowed: ${matched.allowedStatuses.join(', ')}).`,
            };
          }

          return { decision: 'abstain' };
        },
      },
      collectors: {
        'ontology-glossary': (ctx: RuntimeContext, _input: ContextBuildInput): readonly ContextItem[] => {
          if (terms.length === 0) return [];
          return [
            {
              id: 'ontology:glossary',
              source: 'system',
              tenantId: ctx.tenantId,
              kind: 'ontology_glossary',
              content: {
                terms: terms.map((t) => ({
                  canonical: t.canonical,
                  ...(t.description !== undefined ? { description: t.description } : {}),
                  ...(t.aliases !== undefined ? { aliases: t.aliases } : {}),
                  ...(t.requiredFields !== undefined ? { requiredFields: t.requiredFields } : {}),
                  ...(t.allowedStatuses !== undefined ? { allowedStatuses: t.allowedStatuses } : {}),
                  ...(t.fieldTypes !== undefined ? { fieldTypes: t.fieldTypes } : {}),
                  ...(t.allowedRelations !== undefined ? { allowedRelations: t.allowedRelations } : {}),
                })),
              },
              tainted: false,
            },
          ];
        },
      },
    };
  },
};

export function createOntologyKit(): KitDefinition {
  return ontologyKit;
}

export default ontologyKit;
