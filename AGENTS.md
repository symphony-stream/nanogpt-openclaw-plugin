# AGENTS.md — Codex CLI Runbook for NanoGPT Plugin

Living document for Codex CLI + human contributors. Keep this updated when behavior, workflows, or constraints change.

## Project Overview

- Package: `@openclaw/nano-gpt`
- Provider ID: `nano-gpt`
- Type: OpenClaw provider plugin
- Purpose: NanoGPT support in OpenClaw with API-key auth, dynamic model catalog, and usage/balance tracking
- Repository: `http://git.search.dontexist.com/openclaw/nano-gpt-plugin`

## Repository Map

- `AGENTS.md`: operational guide for Codex/humans
- `PLAN.md`: planning and replanning notes
- `README.md`: user-facing setup/usage documentation
- `openclaw.plugin.json`: plugin metadata, auth config, and capability contracts
- `package.json`: scripts + package metadata
- `src/index.ts`: re-exports the plugin entry
- `src/provider.ts`: plugin entry; registers the text provider, its model catalog, the video provider, and the status tool
- `src/catalog.ts`: text catalog fetch + all-model catalog (text/video/image/audio/embedding) with cache, pricing summaries
- `src/video.ts`: `video_generate` provider — capabilities from the video-models catalog, submit/poll/download
- `src/usage.ts`: subscription usage + balance clients and the provider usage hooks
- `src/status-tool.ts`: `nano_gpt_status` agent tool
- `src/api.ts`: base URL, auth headers, error decoding
- `src/sdk.ts`: SDK contract types derived from `OpenClawPluginApi`
- `src/types.ts`: API response/request types
- `tests/`: Vitest unit tests (`helpers.ts` holds fixtures and a recording plugin API)
- `get_models.bsh`: lists the model catalogs from a shell
- `test_results/<YYYY-MM-DD>/`: integration test artifacts

## Host Contract Gotchas

- Built on the public SDK only: `openclaw/plugin-sdk/plugin-entry` (`definePluginEntry`)
  and `openclaw/plugin-sdk/provider-auth`. `plugin-sdk/provider-entry`
  (`defineSingleProviderPluginEntry`) is private-local since July 2026 and has no
  shipped declarations; the oldest OpenClaw this code compiles against is 2026.10.10.
- Relative imports in `src/` must keep their `.js` extension: the package is
  `"type": "module"`, so extensionless imports produce a `dist/` that Node cannot load.
- `openclaw plugins validate --entry` is for tool/feature plugins. Verify this plugin
  with `npm pack` + `openclaw plugins install npm-pack:<tgz> --force --accept-capabilities`,
  then `openclaw plugins inspect nano-gpt --runtime` and `openclaw plugins doctor`.
- The host only calls the usage hooks and lists the video provider when the manifest
  declares them: `contracts.usageProviders` and `contracts.videoGenerationProviders`.
- `GET /api/video/status` returns the finished video as a signed path on NanoGPT's
  content route (`/api/generate-video/content?...`), relative to the API origin, with
  `seed` at the root of the payload. `GET /api/check-balance` only answers POST.
- Video generation is pay-as-you-go only; a 2s 480p clip on the default model costs $0.024.
- The SDK's env lookup (`resolveEnvApiKey`, `isProviderApiKeyConfiguredAsync`) does not see an
  external plugin's declared env var in short-lived host processes: `infer` commands keep a
  metadata snapshot without installed plugins even though `~/.openclaw/.env` is loaded. The
  plugin therefore reads `PROVIDER_ENV_VARS` itself as the last resort (`readDeclaredEnvApiKey`),
  and `isConfiguredAsync` also consults the plugin's own resolution. Verified with a real host
  and a deliberately invalid env-only key: the request reaches NanoGPT and gets 401.
- `openclaw infer video providers` computes its `configured` flag from static facts only
  (config entries, saved profiles, built-in env tables), so it shows `false` for an env-only
  `nano-gpt` key even though auto-selection works. Do not "fix" the plugin for that flag.
- In the Gateway's catalog context `ctx.resolveProviderApiKey()` can return the unresolved
  reference `NANOGPT_API_KEY` instead of the key. The doc rule is that such markers are never
  sent as tokens: `usableApiKey` rejects ALL_CAPS identifiers and the hook resolves the key itself.
- `GET /api/v1/models` is public: an invalid key still gets an ordinary listing, so a rejected
  credential cannot be seen there. The hook checks the key with the free usage endpoint and
  reports `auth-rejected` (no rows) or `unavailable`.
- OpenClaw takes whatever rows a custom `catalog.run` returns, even next to a failed outcome.
  The documented "a failed listing keeps the saved rows" belongs to the host's own strict
  discovery, not to a custom hook: returning seed rows replaced 610 saved models with 2, and
  returning none left 0. Hence `auth-rejected` yields no rows and `unavailable` repeats the last
  listing this process accepted for the same key. Verified on a real Gateway with both keys.
- Only the typed catalog surface is public for external plugins: `catalog.run`,
  `staticCatalog`, `ProviderCatalogResult.outcomes`, and `ctx.providerIds`. `liveModelDiscovery`
  and `buildProvider` exist at runtime but ship without declarations.


## Commit and PR Conventions

### Commit format

- Subject prefixes: `feat:`, `fix:`, `test:`, `docs:`, `chore:`
- Keep subject line under ~72 chars when possible.

Commit subject template:

```text
<type>: <concise change summary>
```

Commit body template (use when not trivial):

```text
Why:
- <problem or requirement>

What changed:
- <change 1>
- <change 2>

Validation:
- `pnpm test`
- `pnpm test -- tests/`
- `openclaw plugins inspect nano-gpt`
- integration artifacts: `test_results/<YYYY-MM-DD>/`
```

Example commit:

```text
fix: wire nano-gpt onboard and model-set integration commands

Why:
- Integration runbook had placeholders for onboarding and model selection.

What changed:
- Added concrete `openclaw onboard --nano-gpt-api-key` command.
- Added `openclaw models set nano-gpt/...` default model step.

Validation:
- Reviewed AGENTS command template block.
```

### Pull request expectations

PR body template:

```markdown
## Summary
- <behavior change 1>
- <behavior change 2>

## Risk / Rollback
- Risk: <low|medium|high>
- Rollback: <how to revert safely>

## Validation
- [ ] `pnpm test`
- [ ] `pnpm test -- tests/`
- [ ] Integration run completed
- Artifacts: `test_results/<YYYY-MM-DD>/`

## Docs Updated
- [ ] `AGENTS.md`
- [ ] `PLAN.md`
- [ ] `README.md`
```

PR title template:

```text
<type>: <short change summary>
```

Always link integration artifact paths when integration was run, e.g. `test_results/<YYYY-MM-DD>/`.
## Required Decisions (Do Not Drift)

- Base URL: `https://nano-gpt.com/api/v1`
- API mode: `openai-completions`
- Auth: `NANOGPT_API_KEY`, resolved in this order — inline `models.providers.nano-gpt.apiKey`, the profile saved by onboarding, the SDK env lookup, then the declared env var as a last resort. An unresolved reference such as the literal `NANOGPT_API_KEY` is never a key (see Host Contract Gotchas).
- Catalog behavior: the manifest declares `modelCatalog.discovery.nano-gpt: "refreshable"`, so the Gateway runs the catalog hook itself at startup and keeps the accepted listing across restarts. The hook is auth-gated, answers with a `ready` outcome plus `modelIdCatalog`, and reuses one listing for 60 s per key.
- Dynamic model resolution: enabled (`resolveDynamicModel`)
- Usage endpoints: `fetchUsageSnapshot` + `fetchBalance`

## Behavior + Mapping Rules

- NanoGPT model IDs may include slashes; pass model IDs through unchanged.
- Pricing is USD per million tokens, the unit of OpenClaw's catalog rows and usage accounting. NanoGPT quotes `pricing.prompt` and `pricing.completion` in that unit already; copy them. Its cache prices are per thousand tokens: `cacheRead = cacheReadInputPer1kTokens * 1_000`, same for `cacheWrite`. Do not divide by a million.
- Omit `contextWindow` when `context_length` is missing or not positive; the runtime supplies its own estimate. `maxTokens` is required on a row, so an unreported `max_output_tokens` falls back to `DEFAULT_MAX_OUTPUT_TOKENS`.
- Map `vision: true` to `input: ["text", "image"]`.
- Map `reasoning: true` to `reasoning: true`.
- Do not refetch catalog on every inference call; fetch lazily and cache.
- Include `include_usage: true` in extra params.
- Known runtime behavior: message-level usage may be zero; canonical usage comes from usage snapshot endpoint.

## Unit Test Location and Workflow

### Where unit tests live

- `tests/provider.test.ts`
- Any new unit tests should be added under `tests/` with `*.test.ts` naming.

### How to run unit tests

```bash
pnpm test
pnpm test -- tests/
```

### Unit test conventions

- Use Vitest (`describe`, `it`, `expect`, `vi`).
- Mock runtime with `createPluginRuntimeStore` and cast to `PluginRuntime`.
- Prefer async mocks via `vi.fn().mockResolvedValue(...)`.
- No live OpenClaw instance required.

## Integration Test

⚠️ **CRITICAL: DELEGATE TO TASK-RUNNER SUBAGENT** ⚠️
When you need to run the integration test, you MUST use the task-runner subagent.
Do NOT run `integration_test.sh` yourself directly.
Instead, delegate this task to the task-runner subagent with appropriate instructions.

Use `integration_test.sh` to run integration tests and collect data.

To verify `include_usage: true` is being added correctly, check that `totalTokens > 0` in collected session `*.jsonl` files.

If you need to run more than 1 or 2 commands against real openclaw, just use the integration test script in order to minimize tokens.
Script includes calls to :
   - openclaw models list
   - openclaw models list --all
   - openclaw models list --json
   - openclaw agent query
   - and more.

**To run integration test via task-runner subagent:**
Delegate to task-runner subagent with prompt containing: "bash integration_test.sh [local|clawhub]"

## Integration Test Pass/Fail Criteria
After running the integration test (via task-runner subagent), you can verify success by checking for these EXPLICIT PASS/FAIL indicators in the output:

✅ **PASS INDICATORS** (grep for these to confirm success):
- "Integration test ($MODE) completed successfully!"
- "totalTokens > 0" in session files (verify usage tracking)
- "contextWindow for minimax-m2.7 correctly shown as 204800"
- High count from "openclaw models list --all | grep nano-gpt | wc -l" (should be lots of models)
- Default model shown in "openclaw models list" output
- "Gateway Health OK" in gateway logs

❌ **FAIL INDICATORS** (grep for these to detect failures):
- Any error messages during script execution
- Non-zero exit code from integration_test.sh
- Missing or empty session *.jsonl files
- "totalTokens == 0" in session files (indicates include_usage not working)
- Context window not showing 204800 for minimax-m2.7
- Low model count from "openclaw models list --all | grep nano-gpt | wc -l"
- Default model not showing in "openclaw models list"
- Gateway health check failures

**To easily check pass/fail status after test completion:**
```bash
# Check for explicit success message
grep "Integration test.*completed successfully" test_results/<YYYY-MM-DD>/*

# Check usage tracking (should be > 0)
grep "totalTokens" test_results/<YYYY-MM-DD>/*jsonl | grep -o '[0-9]*$' | awk '{if ($1 > 0) print "PASS: totalTokens > 0"; else print "FAIL: totalTokens = 0"}'

# Check context window
grep "contextWindow.*204800" test_results/<YYYY-MM-DD>/gateway.log && echo "PASS: contextWindow correct" || echo "FAIL: contextWindow incorrect"

# Check model count (should be lots)
ssh REMOTE_HOST "openclaw models list --all | grep nano-gpt | wc -l" | awk '{if ($1 > 10) print "PASS: lots of models (" $1 ")"; else print "FAIL: only " $1 " models"}'

# Check default model
ssh REMOTE_HOST "openclaw models list" | grep "nano-gpt/minimax/minimax-m2.7" | grep "default" && echo "PASS: default model set" || echo "FAIL: default model not set"
```


## Research Docs Location

Research and design notes live in `docs/`:

- `docs/00-research-notes.md`
- `docs/01-nano-gpt-intro.md`
- `docs/02-nano-gpt-auth.md`
- `docs/03-nano-gpt-models-api.md`
- `docs/04-nano-gpt-usage-api.md`
- `docs/05-openclaw-provider-sdk.md`
- `docs/06-openclaw-existing-integration.md`

## Codex Memory Items

Codex memory directory on this machine:

- `/home/node/.codex/memories`

Current known state:

- Directory exists
- No memory files detected yet

When memory files are added, maintain a short index here:

- `<absolute-memory-file-path>`: `<one-line summary>`

## OpenClaw SDK References

- `/app/docs/plugins/sdk-provider-plugins.md`
- `/app/docs/plugins/sdk-testing.md`

Key imports:

```ts
import { defineSingleProviderPluginEntry } from "openclaw/plugin-sdk/provider-entry";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { PluginRuntime } from "openclaw/plugin-sdk/runtime-store";
```

## Replanning Workflow (README-Feature Driven)

When replanning, use `README.md` `## Features` as the baseline checklist.
Every replan in `PLAN.md` should explicitly map tasks to these features:

- Dynamic model catalog from `https://nano-gpt.com/api/v1/models?detailed=true`
- Auto-populate model capabilities (vision, reasoning, context window, pricing)
- `NANOGPT_API_KEY` handling
- `openclaw onboard --nano-gpt-api-key <key>` flow
- Include `include_usage: true` on outgoing requests
- Subscription usage tracking via `/api/subscription/v1/usage`
- Balance checking via `/api/check-balance`
- Support broad NanoGPT model families (OpenAI, Anthropic, Google, xAI, DeepSeek, Moonshot, Qwen, Groq, and others)

### Replan steps

1. Read current `README.md` features and copy them into a checklist block in `PLAN.md`.
2. Mark each feature as one of: `implemented`, `partial`, `not started`, `needs verification`.
3. Create tasks grouped by feature, with test coverage expectations per task.
4. Identify integration-test evidence needed for each changed feature.
5. After implementation, update:
   - `PLAN.md` status per feature
   - `README.md` features if behavior changed
   - `AGENTS.md` gotchas/workflow if process changed

## Maintenance Checklist

- Keep this file and `PLAN.md` aligned after each major change.
- Add newly discovered gotchas immediately.
- Keep integration procedure accurate and date-stamped where useful.
- Ensure every integration run has artifacts in `test_results/<YYYY-MM-DD>/`.
- If project-level memory files are created, add them to the memory index section above.

## Standard Update Procedure

When making changes that pass integration tests:

1. **Run unit tests**: `pnpm test`
2. **Run integration test**: `bash integration_test.sh`
3. **Update version**: Bump `version` in `package.json` and `openclaw.plugin.json` (semver patch for bug fixes, minor for features)
4. **Commit**: `git add -A && git commit -m "<type>: <change summary>"`
5. **Tag**: `git tag <version>` (e.g. `git tag 0.1.3`)
6. **Push**: `git push && git push --tags`
7. **Publish to clawhub**:
   ```bash
   pnpm build && npx clawhub package publish <plugin-dir> --name @forceconstant/nano-gpt --family code-plugin --version <version> --source-repo ForceConstant/nanogpt-openclaw-plugin --source-commit <commit-sha> --source-ref main
   ```
8. **Verify publish** (via task-runner subagent): `bash integration_test.sh clawhub`

Version format: `0.1.x` for development releases.

### Integration test artifacts

After running `integration_test.sh`, artifacts are saved to `test_results/<YYYY-MM-DD>/`:
- `gateway.log` — gateway service logs
- `*.jsonl` — session transcripts with usage data

Check that `totalTokens > 0` in session files to verify `include_usage: true` is working.
