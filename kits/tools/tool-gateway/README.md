# @neusym/kit-tool-gateway

Mediated tool registration and invocation gateway (`tools@1`) validating schemas, running `action.authorize` guards and `action.execute` intercepts, enforcing freshness `dataContract`s, opening commit approvals, executing allowlisted structured taint declassification, redacting outputs, and running a tool's read-only `probeOperation` hook (live mode only, with credential leasing, redaction, and optional `probeDeclassifies`) so `operation-journal` can settle `UNKNOWN` operations.

A commit or execute tool that can read its target (`readTargetState`) has that live read guarded like a call: before the credential is leased or the target read, `invoke` and the port's `readTargetState` (which shows a pending approval's target to the person deciding it) run the read-only `action.authorize` precheck. A denial (level ceiling, kill switch, revoked grant, policy) is recorded once as `guard.refused`; `invoke` returns it as `denied`, and `readTargetState` rejects with `TARGET_STATE_READ_DENIED` (the guard's code in `guardCode`, its stage in `decidedBy`). When the tool's own `readTargetState` or `probeOperation` hook throws, the port rejects with the error's `code` and its message redacted through `secrets@1` (no `cause`), since the text comes from the external system and may echo the leased credential.

Every `execute` or `commit` call gets its operation key before any guard runs: the caller's `opKey`, else a business key from the tool's `opKeyFields` (`<opKeyPrefix ?? name>:<sha256>`, `OP_KEY_FIELD_MISSING` when one is absent), else an `auto:` key from the task and run (or trace), the model's call id, the tool and its arguments. Guards, approvals, `action.execute` intercepts and the tool (`env.opKey`) all see that key. When `operations@1` already holds it `CONFIRMED` for the same tool and arguments, the call is answered from the record (`idempotentReplay: true` on the result, its span and `action.completed`) after a precheck as a `read` of the tool, so no single-use approval, grant or budget is spent on a call that changes nothing; the same key with other arguments is refused (`OPERATION_PARAMS_MISMATCH`). A call from a tainted context (the request's `tainted`, or the calling run's checkpoint through `tasks@1`) is never answered from the record: it goes the normal way, where the taint guard refuses it like any tainted write, and learns nothing from the record.

Outside live work only a `read` reaches the live tool. In `shadow` or `simulation` mode, a `draft`, `execute` or `commit` call that no `action.execute` gate stage answered (an eval replay's recording, a simulation dry run, the release shadow gate) is refused at the end of the chain with `SHADOW_SIDE_EFFECT_BLOCKED`, the code those gates use, before any credential is leased; the refusal is marked not started, so a write-ahead journal forgets it. A workspace that loads none of those kits still never runs a write from a replay or a simulation.

## Manifest Overview

| Field | Value |
|---|---|
| **Kit ID** | `tool-gateway` |
| **Package** | `@neusym/kit-tool-gateway@0.1.0` |
| **Section** | `tools` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Minimum Level** | `review` |
| **Provides Ports** | `tools@1` |
| **Requires Ports** | — |
| **Optional Ports** | `approvals@1`, `operations@1`, `secrets@1`, `tasks@1` |

## Extension Points

- **Runs:** `action.authorize`, `action.execute`

## Events

- **Publishes:** `action.completed`
- **Listens:** —

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `enforceDataContractFreshness` | `boolean` | `true` | No | — |
| `maxClockSkewMs` | `integer` | `2000` | No | How far a connector's fetchedAtMs may lie in the future (clock skew) before the payload is quarantined as FUTURE_FETCH_TIMESTAMP. *(min: 0)* |
| `declassificationAllowlist` | `string[]` | `[]` | No | Explicitly allowlisted read-effect tool names permitted to declassify untrusted external data via their declared bounded outputSchema. |
| `maxDeclassifiedStringLength` | `integer` | `256` | No | Upper bound on maxLength for string fields in declassified tool outputs. *(min: 1, max: 256)* |
| `maxDeclassifiedBytes` | `integer` | `8192` | No | Maximum serialized UTF-8 byte size of a declassified tool output payload. *(min: 64, max: 65536)* |
| `requireAllowlistForTrustedRead` | `boolean` | `false` | No | When true, a tool's own untrusted: false is honored only for tools in trustedReadAllowlist: any other tool's output counts as untrusted (and taints the run) unless an allowlisted declassifies policy cleared it. Turn it on where connectors are third-party code. |
| `trustedReadAllowlist` | `string[]` | `[]` | No | Tools whose own untrusted: false is honored under requireAllowlistForTrustedRead: exact names, or a namespace as "prefix.*" ("delegation.*"). |

## Registration

A tool's name is held for the process by whoever registered it first, a kit or the host. A second registration of the name throws `TOOL_ALREADY_REGISTERED` and names the holder, even when the holder itself tries, since it could swap the tool's effect or implementation; tools@1 has no unregister. The gateway records the kit that registered each tool, as the kernel names the caller (`handles.callerKitId()`), as the descriptor's `registeredBy` (absent when the host registered it), so a guard, an approval or an audit can see whose code a tool runs. A definition cannot set it.

## Workspace Wiring

```yaml
level: review
kits:
  - "@neusym/kit-tool-gateway@0.1.0"
```
