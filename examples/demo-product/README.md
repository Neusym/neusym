# examples/demo-product

Neutral external product reference showing how an application consumes Neusym kits, profiles, and `@neusym/contract-tools` with zero modifications to `core/` or any kit.

## Contents

- **`workspace.json`** — Declares `level: "review"`, `profile: "test"`, `packs: ["./pack.json"]`, `13` `@neusym/kit-*@0.1.0` packages by package name (the nine `review` kits plus `diagnostics`, `evals`, `worker-pool`, and `scheduler`), `grants.systemStore: ["tenancy"]`, `grants.contextIssuer: ["worker-pool", "scheduler"]`, and `kitConfigs.evals.autoCaptureSuite: "rated-down"` (every run rated down becomes an eval case).
- **`pack.json`** — Declares `id: "demo-product"`, `minLevel: "review"`, `needsPorts: ["tools@1", "executor@1"]`, connector `"@neusym/example-connector-demo"`, and `line: ["inspect", "report"]` (never names kit ids).
- **`connectors/connector-demo/` (`@neusym/example-connector-demo`)** — Fixture connector built strictly against `@neusym/sdk` and `@neusym/contract-tools`. Default-exports a `ConnectorDefinition<ToolDefinition>` (plus `createDemoTools`) providing the read-only `demo_inspect` tool with argument validation, freshness `dataContract` (`maxAgeMs: 60000`), and manifest-validated `configSchema` (`simulateStaleData`).

## Verification

```bash
npm run build
node apps/cli/dist/src/index.js plan examples/demo-product
node apps/cli/dist/src/index.js lock examples/demo-product --write

# Offline run on the scripted model: prints the answer, the span tree and the run summary
echo '[{"toolCalls":[{"id":"c1","toolName":"demo_inspect","args":{"itemId":"item-1"}}]},{"text":"item-1 is healthy."}]' > /tmp/turns.json
node apps/cli/dist/src/index.js run examples/demo-product "Inspect item-1" --model-turns /tmp/turns.json
```

The `test` profile keeps state in memory, so each CLI invocation starts empty; bind a durable store (`profile: "local"` or `bindingOverrides.store` on `@neusym/driver-store-sqlite`) to rate and replay runs across invocations.

End-to-end package-name boot of this workspace (kits + profile drivers + `demoConnector`) is verified in [`scenarios/test/review-acceptance.test.ts`](../../scenarios/test/review-acceptance.test.ts).

## Verified Item Status (`status-report/`)

The `status-report` workspace accepts requests of the form `Inspect <itemId>`. Its read-only product kit checks the final answer against the last `demo_inspect` observation on that task's run. The connector declares the two facts the verifier needs, `itemId` and `status`. The harness retains those fields only when the trusted result passes the gateway and the model's context filters preserve their values.

Run the three examples from the repository root after `npm install` and `npm run build`. The connector fixture reports that `item-1` is healthy.

```sh
demo=examples/demo-product/status-report
node apps/cli/dist/src/index.js run "$demo" "Inspect item-1" --model-turns "$demo/turns/matching.json"
node apps/cli/dist/src/index.js run "$demo" "Inspect item-1" --model-turns "$demo/turns/corrected.json"
node apps/cli/dist/src/index.js run "$demo" "Inspect item-1" --model-turns "$demo/turns/contradicting.json"
```

The matching answer completes. In `corrected.json` the first answer is refused, the model is told why, and its second answer completes. In `contradicting.json` the model repeats the wrong answer, so the run exits with code 1 and `STATUS_CONTRADICTED`. Missing, ambiguous, untrusted, or expired evidence yields `STATUS_UNVERIFIED`. The workspace accepts one status sentence or a structured object with just `itemId` and `status`. When both are present, both must agree. Freshness is checked again at completion, with a 60-second window.
