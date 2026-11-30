# @neusym/kit-tenancy

Tenant scope authorization (`scopes@1`, host-only `grantScope`/`revokeScope`), permanent scope-id revocation, and cross-tenant output DLP registry (`dlp@1`, operator-only via `systemStore`). Every context build and output release checks the text against every other tenant's markers; each check reads only the registry head (every marker write rewrites it in the same commit), and the full registry is read again, and each tenant's single compiled matcher rebuilt, only after the head moved, so a marker registered or removed through any kernel sharing the store applies on the next check.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `tenancy` |
| **Package** | `@neusym/kit-tenancy@0.1.0` |
| **Section** | `permissions` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `scopes@1`, `dlp@1` |
| **Requires Ports** | — |
| **Optional Ports** | — |
| **Special Grants Requested** | `systemStore` |

## Extension Points

| Point | Kind | Stage | Phase | Optional |
|---|---|---|---|---|
| `trigger.admit` | `guard` | `tenant-admit` | `identity` | Yes |
| `context.build` | `filter` | `tenant-filter` | `isolate` | Yes |
| `action.authorize` | `guard` | `tenant-scope` | `tenant` | No |
| `output.release` | `guard` | `tenant-dlp` | `tenant-dlp` | Yes |

## Events

- **Publishes:** `scope.revoked`
- **Listens:** —

## Owned State & Collections

- **Owns:** `scope`

| Collection | Indexes |
|---|---|
| `scopes` | `by_actor` (`actorId`) |
| `dlp_markers` | `by_kind` (`kind`) |

## Configuration (`configSchema`)

No configuration options (`{}`).

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-tenancy@0.1.0"
grants:
  systemStore: ["tenancy"]
```
