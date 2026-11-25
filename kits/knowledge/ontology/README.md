# @nsym/kit-ontology

Declarative domain vocabulary and schema kit validating structured facts at `memory.admit` and injecting trusted domain glossaries at `context.build`.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `ontology` |
| **Package** | `@nsym/kit-ontology@0.1.0` |
| **Section** | `knowledge` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | — |
| **Requires Ports** | — |
| **Optional Ports** | — |

## Extension Points


| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `memory.admit` | `guard` | `ontology-check` | `schema` | Yes |
| `context.build` | `collect` | `ontology-glossary` | `knowledge` | Yes |

## Owned State & Collections

- **Owns:** `ontology_term`

| Collection | Indexes |
|---|---|
| `ontology_terms` | `by_canonical` (`canonical`) |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `strictEntityTypes` | `boolean` | `false` | No | — |
| `terms` | `object[]` | `[]` | No | — |

## Workspace Wiring

```yaml
level: review
kits:
  - "@nsym/kit-ontology@0.1.0"
```
