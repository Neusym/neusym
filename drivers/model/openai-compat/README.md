# @neusym/driver-model-openai-compat

OpenAI-compatible client (OpenAI, OpenRouter, LiteLLM, Portkey, Bifrost, Ollama, llama.cpp, vLLM).

## Manifest Overview

| Field | Value |
|---|---|
| **Driver ID** | `model-openai-compat` |
| **Package** | `@neusym/driver-model-openai-compat@0.1.0` |
| **Port** | `model@1` |
| **Target Profile** | `local` |
| **Status** | Built |
| **Edition** | Open Source (`Apache-2.0`) |
| **Network Access** | Yes (`network: true`) |
| **Capabilities** | `tool-calling`, `structured-output`, `streaming`, `multimodal` |
| **Requires Ports** | — |

## Configuration (`configSchema`)

| Option | Type | Default | Required | Description |
|---|---|---|---|---|
| `baseUrl` | `string` | — | Yes | *(minLength: 1)* |
| `defaultModel` | `string` | — | Yes | *(minLength: 1)* |
| `provider` | `string` | — | No | *(minLength: 1)* |
| `inputUsdPerMillion` | `number` | `0` | No | *(min: 0)* |
| `outputUsdPerMillion` | `number` | `0` | No | *(min: 0)* |
| `cachedInputUsdPerMillion` | `number` | — | No | *(min: 0)* |
| `modelPricing` | `object` | — | No | — |
| `defaultHeaders` | `object` | — | No | — |
| `timeoutMs` | `integer` | `120000` | No | *(min: 1)* |
| `streamIdleTimeoutMs` | `integer` | `timeoutMs` | No | For a streamed answer, once its headers are in: the longest gap between two chunks. The stream as a whole is limited by `maxStreamMs` instead of `timeoutMs` *(min: 1)*. |
| `maxStreamMs` | `integer` | `1800000` | No | The longest a streamed answer may run *(min: 1000)*. |
| `maxResponseBytes` | `integer` | `8388608` | No | *(min: 1024)* |
| `allowInsecureHttp` | `boolean` | `false` | No | — |
| `forwardRunIdentity` | `boolean` | `false` | No | — |

## Profile / Override Binding

```json
{
  "model": {
    "driver": "@neusym/driver-model-openai-compat",
    "config": {},
    "secrets": {}
  }
}
```

## Rotating the API key

Bind `apiKey` from the vault (for example `"apiKey": "vault:MODEL_API_KEY"`) and the loader keeps it fresh: when the vault hands out a new value, the driver sends it from the next request on, and a request already on its way finishes with the key it was sent with. An empty or missing key is refused (the loader reports it), and the driver keeps sending the current one.
