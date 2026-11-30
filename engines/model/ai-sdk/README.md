# @neusym/engine-model-ai-sdk

Multi-provider proposal-only model engine backed by Vercel AI SDK providers (OpenAI, Anthropic, Google, OpenAI-compatible).

## Manifest Overview

| Field | Value |
|---|---|
| **Engine ID** | `model-ai-sdk` |
| **Package** | `@neusym/engine-model-ai-sdk@0.1.0` |
| **Port** | `model@1` |
| **Target Profile** | `by-need` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | Yes (`network: true`) |
| **Capabilities** | `tool-calling`, `multi-provider`, `structured-output`, `streaming`, `multimodal` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `defaultModel` | `string` | — | Yes | *(minLength: 1)* |
| `defaultProvider` | `string` | — | No | *(minLength: 1)* |
| `providers` | `object` | — | No | — |
| `modelPricing` | `object` | — | No | — |
| `timeoutMs` | `integer` | `120000` | No | *(min: 1)* |

## Profile / Override Binding

```json
{
  "model": {
    "driver": "@neusym/engine-model-ai-sdk",
    "config": {},
    "secrets": {}
  }
}
```
