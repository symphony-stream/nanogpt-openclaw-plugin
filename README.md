# @forceconstant/nano-gpt

NanoGPT provider plugin for OpenClaw: text models, video generation, and
subscription tracking through nano-gpt.com.

## Requirements

- OpenClaw **2026.10.10 or newer** (built and tested against 2026.11.10).
- A NanoGPT API key from your nano-gpt.com dashboard.

## Features

- Text models: live catalog from `https://nano-gpt.com/api/v1/models?detailed=true`
  with vision, reasoning, context window and prices (USD per million tokens,
  including cache) filled in per model. The Gateway refreshes the list itself
  and keeps the last accepted one across restarts, so new NanoGPT models appear
  without a plugin update.
- Video generation through OpenClaw's `video_generate` tool. Modes, durations,
  resolutions and aspect ratios are read per model from the live
  `/api/v1/video-models` catalog instead of hardcoded tables.
- Subscription check: quota windows and pay-as-you-go balance in
  `openclaw status --usage`, plus the `nano_gpt_status` agent tool.
- `nano_gpt_status` also lists and searches every catalog NanoGPT publishes:
  text, video, image, audio and embedding models.
- Onboarding with `openclaw onboard --nano-gpt-api-key <key>`.

Video generation is **not** included in the NanoGPT subscription: every video is
billed to the pay-as-you-go balance.

## Installation

### Local build

```bash
npm install
npm run build
npm pack --pack-destination /tmp
openclaw plugins install npm-pack:/tmp/forceconstant-nano-gpt-<version>.tgz --force --accept-capabilities
```

### From ClawHub

```bash
openclaw plugins install clawhub:@forceconstant/nano-gpt
```

The ClawHub release is the upstream 0.1.x line; it predates video generation
and needs OpenClaw ≤ 2026.4.x to build. For multi-agent setups, copy
`auth-profile.json` to each agent and delete each agent's `models.json` so the
model list is refreshed.

## Usage

### Onboard

```bash
openclaw onboard --nano-gpt-api-key <your-key>
```

The key may also live in the `NANOGPT_API_KEY` environment variable (for example in
`~/.openclaw/.env`); a key saved by onboarding takes precedence over it.

### Text models

Reference any NanoGPT model with the `nano-gpt/` prefix:

```bash
openclaw models list --provider nano-gpt
openclaw models set nano-gpt/anthropic/claude-opus-4.6
```

The Gateway loads the model list when it starts and after a plugin reload; the
first listing of a fresh install appears a few seconds after startup. A
rejected key lists no `nano-gpt` models until it is fixed, and a model id you
type still resolves even when it is not in the list.

### Video

Ask the agent to generate a video, or drive the same provider from the CLI:

```bash
openclaw infer video providers --json
openclaw infer video generate \
  --model nano-gpt/bytedance-seedance-v1-pro-fast \
  --prompt "A lobster surfing at sunset" \
  --duration 5 --resolution 480P \
  --output ./clip.mp4
```

Omit `--model` to use the default (`bytedance-seedance-v1-pro-fast`). Image and
video references go through `video_generate`'s `image`/`images`/`video` inputs
when the model supports them; `providerOptions` accepts `seed` (number) and
`negative_prompt` (string).

Generated videos are downloaded when they finish because NanoGPT only hosts
them for about a day.

### Subscription and balance

```bash
openclaw status --usage
```

In chat, ask the agent to check the subscription or to list available models; it
calls `nano_gpt_status`, which takes `action: "status" | "models"` with optional
`kind`, `query` and `limit`.

## Configuration

The plugin does not require any configuration beyond the API key.

## Development

```bash
npm install
npm run build   # tsc -> dist/
npm test        # vitest
npm run lint    # tsc --noEmit
```

`openclaw` is pinned as a dev dependency because the plugin compiles against
the SDK declarations shipped with that exact version.

`get_models.bsh` lists the model catalogs from a shell:

```bash
NANOGPT_API_KEY=<key> ./get_models.bsh [text|video|image|audio|embedding|all]
```

## License

MIT
