# examples/demo-product

Neutral external product reference showing how an application consumes Neusym kits, profiles, and `@nsym/contract-tools` with zero modifications to `core/` or any kit.

## Contents

- **`workspace.json`** — Declares `level: "review"`, `profile: "test"`, `packs: ["./pack.json"]`, the 11 `@nsym/kit-*@0.1.0` packages by package name (the nine `review` kits plus `diagnostics` and `evals`), `grants.systemStore: ["tenancy"]`, and `kitConfigs.evals.autoCaptureSuite: "rated-down"` (every run rated down becomes an eval case).
- **`pack.json`** — Declares `id: "demo-product"`, `minLevel: "review"`, `needsPorts: ["tools@1", "executor@1"]`, connector `"@nsym/example-connector-demo"`, and `line: ["inspect", "report"]` (never names kit ids).
- **`connectors/connector-demo/` (`@nsym/example-connector-demo`)** — Fixture connector built strictly against `@nsym/sdk` and `@nsym/contract-tools`. Default-exports a `ConnectorDefinition<ToolDefinition>` (plus `createDemoTools`) providing the read-only `demo_inspect` tool with argument validation, freshness `dataContract` (`maxAgeMs: 60000`), and manifest-validated `configSchema` (`simulateStaleData`).

## Verification

```bash
npm run build
node apps/cli/dist/src/index.js plan examples/demo-product

# Offline run on the scripted model: prints the answer, the span tree and the run summary
echo '[{"toolCalls":[{"id":"c1","toolName":"demo_inspect","args":{"itemId":"item-1"}}]},{"text":"item-1 is healthy."}]' > /tmp/turns.json
node apps/cli/dist/src/index.js run examples/demo-product "Inspect item-1" --model-turns /tmp/turns.json
```

The `test` profile keeps state in memory, so each CLI invocation starts empty; bind a durable store (`bindingOverrides.store` on `@nsym/engine-store-sqlite`) to rate and replay runs across invocations.

End-to-end package-name boot of this workspace (kits + profile engines + `demoConnector`) is also verified in [`scenarios/test/review-acceptance.test.ts`](../../scenarios/test/review-acceptance.test.ts).
