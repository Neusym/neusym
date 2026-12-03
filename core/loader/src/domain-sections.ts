import { validateConfig, type ConfigPropertySchema, type KitManifest } from '@neusym/sdk';

// Which kit takes which declarative domain section into its config. A kit says so in its own
// configSchema: the config key a section feeds carries `"x-domainSection"`, so the loader knows no kit
// by id and a third-party kit can take a section the same way.

/** The sections of a `domain` block (a pack's or the workspace's) that kits take into their config. */
export const DOMAIN_SECTIONS = ['ontology', 'rules', 'skills', 'triggers', 'eventRoutes'] as const;
export type DomainSectionName = (typeof DOMAIN_SECTIONS)[number];

/**
 * What a section yields for one config key: its items (objects, from inline entries and its files),
 * the text of its Markdown files (`markdown`: skills), or its one flag (`strictEntityTypes`: ontology,
 * true when any source sets it, used when the kit's config leaves it unset).
 */
export type DomainSectionPart = 'items' | 'markdown' | 'strictEntityTypes';

/** The parts each section has, and the config value type each part feeds. */
const SECTION_PARTS: Readonly<Record<DomainSectionName, Readonly<Partial<Record<DomainSectionPart, 'array' | 'boolean'>>>>> = {
  ontology: { items: 'array', strictEntityTypes: 'boolean' },
  rules: { items: 'array' },
  skills: { items: 'array', markdown: 'array' },
  triggers: { items: 'array' },
  eventRoutes: { items: 'array' },
};

/**
 * The configSchema annotation by which a kit takes a domain section into one of its config keys:
 * `"x-domainSection": { "section": "rules", "label": "declarative rule table" }` on the key. Optional
 * fields: `part` (default `items`), `idField` (the item field two sources may not both name the same
 * value of, default `id`; items without one are not compared) and `idIgnoresCase`. Config validation
 * ignores the annotation.
 */
export const DOMAIN_SECTION_ANNOTATION = 'x-domainSection';

/** One config key of one kit that a domain section feeds. */
export interface DomainSectionConsumer {
  readonly kitId: string;
  readonly configKey: string;
  readonly section: DomainSectionName;
  readonly part: DomainSectionPart;
  /** What one item is called in errors (`intake trigger`). */
  readonly label: string;
  readonly idField: string;
  readonly idIgnoresCase: boolean;
  /** The config key's schema: the section's values are checked against it before they are merged. */
  readonly schema?: ConfigPropertySchema;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSectionName(value: unknown): value is DomainSectionName {
  return typeof value === 'string' && (DOMAIN_SECTIONS as readonly string[]).includes(value);
}

/**
 * The domain sections the given kits take, read from the `x-domainSection` annotations on their
 * configSchema keys. An annotation naming an unknown section or part, or on a key whose type cannot
 * hold the part, is refused: a kit that meant to take a section would otherwise silently get nothing.
 */
export function domainSectionConsumers(kits: readonly Pick<KitManifest, 'id' | 'configSchema'>[]): readonly DomainSectionConsumer[] {
  const out: DomainSectionConsumer[] = [];
  for (const kit of kits) {
    for (const [configKey, schema] of Object.entries(kit.configSchema?.properties ?? {})) {
      const raw = (schema as unknown as Readonly<Record<string, unknown>>)[DOMAIN_SECTION_ANNOTATION];
      if (raw === undefined) continue;
      const where = `Kit "${kit.id}" configSchema.properties.${configKey}["${DOMAIN_SECTION_ANNOTATION}"]`;
      if (!isPlainObject(raw) || !isSectionName(raw.section)) {
        throw new Error(`${where} must be an object naming a domain section (${DOMAIN_SECTIONS.join(', ')}).`);
      }
      const section = raw.section;
      const part = raw.part ?? 'items';
      const valueType = typeof part === 'string' ? SECTION_PARTS[section][part as DomainSectionPart] : undefined;
      if (valueType === undefined) {
        throw new Error(`${where}: domain.${section} has no part ${JSON.stringify(part)} (it has ${Object.keys(SECTION_PARTS[section]).join(', ')}).`);
      }
      if (schema.type !== valueType) {
        throw new Error(`${where}: the ${String(part)} of domain.${section} needs a config key of type ${valueType}, not ${String(schema.type)}.`);
      }
      for (const field of ['label', 'idField'] as const) {
        if (raw[field] !== undefined && (typeof raw[field] !== 'string' || raw[field].trim().length === 0)) {
          throw new Error(`${where}.${field} must be a non-empty string.`);
        }
      }
      if (raw.idIgnoresCase !== undefined && typeof raw.idIgnoresCase !== 'boolean') {
        throw new Error(`${where}.idIgnoresCase must be a boolean.`);
      }
      out.push({
        kitId: kit.id,
        configKey,
        section,
        part: part as DomainSectionPart,
        label: typeof raw.label === 'string' ? raw.label.trim() : `domain.${section} entry`,
        idField: typeof raw.idField === 'string' ? raw.idField.trim() : 'id',
        idIgnoresCase: raw.idIgnoresCase === true,
        schema,
      });
    }
  }
  return out;
}

/**
 * TRANSITIONAL: the domain sections the five kits that take one declare in their kit.json
 * (`x-domainSection`), by kit id, for callers of `resolveWorkspaceDomain` that pass only the loaded
 * kits' ids (`loadedKitIds`) or no kits at all, as apps/server and apps/cli still do. A caller that
 * passes the loaded kits' manifests (`kits`; `openWorkspaceSession` does) never reads it. It goes
 * once the hosts pass manifests; until then a test keeps it equal to what those kits declare.
 */
export const TRANSITIONAL_DOMAIN_SECTION_CONSUMERS: readonly DomainSectionConsumer[] = [
  { kitId: 'ontology', configKey: 'terms', section: 'ontology', part: 'items', label: 'ontology term', idField: 'canonical', idIgnoresCase: true },
  { kitId: 'ontology', configKey: 'strictEntityTypes', section: 'ontology', part: 'strictEntityTypes', label: 'domain.ontology entry', idField: 'id', idIgnoresCase: false },
  { kitId: 'rules', configKey: 'tables', section: 'rules', part: 'items', label: 'declarative rule table', idField: 'id', idIgnoresCase: false },
  { kitId: 'skills', configKey: 'packages', section: 'skills', part: 'items', label: 'skill package', idField: 'id', idIgnoresCase: false },
  { kitId: 'skills', configKey: 'markdownPackages', section: 'skills', part: 'markdown', label: 'domain.skills entry', idField: 'id', idIgnoresCase: false },
  { kitId: 'intake', configKey: 'triggers', section: 'triggers', part: 'items', label: 'intake trigger', idField: 'id', idIgnoresCase: false },
  { kitId: 'event-router', configKey: 'routes', section: 'eventRoutes', part: 'items', label: 'event-router route', idField: 'id', idIgnoresCase: false },
];

/** What one source (a pack's or the workspace's `domain`) gives one section. */
export interface DomainSectionSource {
  readonly label: string;
  /** Whether the source declares the section at all (an ontology with no terms still counts). */
  readonly present: boolean;
  readonly items: readonly Record<string, unknown>[];
  readonly markdown: readonly string[];
  readonly strictEntityTypes?: boolean;
}

/**
 * Merges each section the sources declare into the config of the kits that take it: items and Markdown
 * text before the entries the workspace's `kitConfigs` already lists, a flag only where the config
 * leaves it unset. Two sources naming one item id (by each consumer's `idField`) are refused. With
 * `check`, a section no consumer takes is refused (`missing` words the error), and each source's
 * values are checked against the consumer's config schema before they are merged.
 */
export function mergeDomainSections(
  sources: Readonly<Record<DomainSectionName, readonly DomainSectionSource[]>>,
  consumers: readonly DomainSectionConsumer[],
  mergedConfigs: Record<string, Record<string, unknown>>,
  options: { readonly missing?: (section: DomainSectionName) => Error; readonly checkSchemas?: boolean }
): void {
  for (const section of DOMAIN_SECTIONS) {
    const declared = sources[section].filter((s) => s.present);
    if (declared.length === 0) continue;
    const takers = consumers.filter((c) => c.section === section);
    if (takers.length === 0) {
      if (options.missing) throw options.missing(section);
      continue;
    }
    for (const consumer of takers) {
      const values = (source: DomainSectionSource): readonly unknown[] =>
        consumer.part === 'items' ? source.items : consumer.part === 'markdown' ? source.markdown : [];
      if (options.checkSchemas && consumer.schema !== undefined) {
        for (const source of declared) {
          const value = consumer.part === 'strictEntityTypes' ? source.strictEntityTypes : values(source);
          if (value === undefined || (Array.isArray(value) && value.length === 0)) continue;
          const checked = validateConfig(
            { type: 'object', additionalProperties: false, properties: { [consumer.configKey]: consumer.schema } },
            { [consumer.configKey]: value },
            `kitConfigs.${consumer.kitId}`
          );
          if (!checked.ok) {
            throw new Error(`Declarative domain.${section} in ${source.label} does not fit kit "${consumer.kitId}": ${checked.errors.join('; ')}`);
          }
        }
      }
      const prev = mergedConfigs[consumer.kitId] ?? {};
      if (consumer.part === 'strictEntityTypes') {
        let flag: boolean | undefined;
        for (const source of declared) {
          if (source.strictEntityTypes !== undefined) flag = flag === true || source.strictEntityTypes;
        }
        mergedConfigs[consumer.kitId] = {
          ...prev,
          ...(prev[consumer.configKey] === undefined && flag !== undefined ? { [consumer.configKey]: flag } : {}),
        };
        continue;
      }
      const seenIds = new Set<string>();
      const merged: unknown[] = [];
      for (const source of declared) {
        for (const value of values(source)) {
          if (consumer.part === 'items' && isPlainObject(value)) {
            const raw = value[consumer.idField];
            const id = typeof raw === 'string' ? raw.trim() : '';
            const key = consumer.idIgnoresCase ? id.toLowerCase() : id;
            if (key.length > 0) {
              if (seenIds.has(key)) {
                throw new Error(
                  `Duplicate ${consumer.label}${consumer.idField === 'id' ? ' id' : ''} "${id}" declared in ${source.label}.`
                );
              }
              seenIds.add(key);
            }
          }
          merged.push(structuredClone(value));
        }
      }
      const prevList = Array.isArray(prev[consumer.configKey]) ? (prev[consumer.configKey] as unknown[]) : [];
      mergedConfigs[consumer.kitId] = {
        ...prev,
        ...(merged.length > 0 || prevList.length > 0 ? { [consumer.configKey]: [...merged, ...prevList] } : {}),
      };
    }
  }
}
