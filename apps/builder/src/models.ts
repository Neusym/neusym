import type { Draft } from './draft.js';

/** Where an environment's agent gets its model, as the builder offers it. */
export type ModelSource = 'subscription' | 'anthropic-api' | 'openai-compatible' | 'scripted';
export const MODEL_SOURCES: readonly ModelSource[] = ['subscription', 'anthropic-api', 'openai-compatible', 'scripted'];

export interface ModelChoice {
  readonly source: ModelSource;
  readonly model?: string;
  /** For `openai-compatible`: the endpoint (default the local Ollama address). */
  readonly baseUrl?: string;
  /** For `openai-compatible`: the environment variable holding its key, if it needs one. */
  readonly apiKeyEnv?: string;
}

export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';
const OLLAMA = 'http://127.0.0.1:11434/v1';

/** The `bindingOverrides.model` entry for a choice; `undefined` leaves the profile's own model. */
export function modelBinding(c: ModelChoice): Record<string, unknown> | undefined {
  switch (c.source) {
    case 'subscription':
      return { driver: '@neusym/driver-model-claude-cli', config: { defaultModel: c.model ?? DEFAULT_CLAUDE_MODEL } };
    case 'anthropic-api':
      return {
        driver: '@neusym/driver-model-ai-sdk',
        config: {
          defaultModel: `anthropic/${c.model ?? DEFAULT_CLAUDE_MODEL}`,
          providers: { anthropic: { kind: 'anthropic', apiKeySecret: 'anthropicApiKey' } },
        },
        secrets: { anthropicApiKey: 'vault:ANTHROPIC_API_KEY' },
      };
    case 'openai-compatible':
      return {
        driver: '@neusym/driver-model-openai-compat',
        config: { baseUrl: c.baseUrl ?? OLLAMA, defaultModel: c.model ?? 'llama3.2' },
        ...(c.apiKeyEnv ? { secrets: { apiKey: `vault:${c.apiKeyEnv}` } } : {}),
      };
    case 'scripted':
      // Bound by name: dropping the binding would leave the profile's own model, which on the
      // local profile is a real (OpenAI-compatible) one.
      return { driver: '@neusym/driver-model-scripted' };
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** What answers for the environment's agent, in plain words. */
export function describeModel(d: Draft): { readonly text: string; readonly real: boolean } {
  const b = d.bindingOverrides.model as { driver?: string; config?: Record<string, unknown> } | undefined;
  const driver = b?.driver ?? '';
  const model = str(b?.config?.defaultModel);
  if (driver.endsWith('/driver-model-claude-cli')) return { text: `${model ?? DEFAULT_CLAUDE_MODEL} through the claude CLI, under the Claude plan it is logged in to`, real: true };
  if (driver.endsWith('/driver-model-ai-sdk')) return { text: `${model ?? 'a model'} through the AI SDK (API key from the vault)`, real: true };
  if (driver.endsWith('/driver-model-openai-compat')) return { text: `${model ?? 'a model'} at ${str(b?.config?.baseUrl) ?? OLLAMA} (OpenAI-compatible)`, real: true };
  if (driver.endsWith('/driver-model-scripted')) return { text: 'a scripted model (replays given turns, no real model)', real: false };
  if (driver.length > 0) return { text: `${model ?? 'a model'} through ${driver}`, real: true };
  if (d.profile === 'local') return { text: `the local profile's OpenAI-compatible model at ${OLLAMA} (Ollama by default)`, real: true };
  if (d.profile === 'test') return { text: "the test profile's scripted model (no real model)", real: false };
  return { text: `the model of profile ${d.profile}`, real: true };
}
