# `@leap-ai/sdk`

Official TypeScript and JavaScript SDK for the [Leap API](https://www.tryleap.ai/developers?utm_source=github&utm_medium=referral&utm_campaign=leap_js&utm_content=readme_hero). Generate images, video, voice, music, sound effects, 3D models, and transcripts from one API and one balance.

- **Generated from OpenAPI 3.1:** Types in `src/generated/schema.d.ts` come directly from `https://www.tryleap.ai/docs/openapi.json` and fail CI if they drift.
- **Zero runtime dependencies:** Uses standard `fetch` and Web Crypto in Node 20+, Bun, Deno, and Edge runtimes.
- **Safe by default:** Sends UUID `idempotency-key` headers on create, retries `429` and `5xx` with the same key, never forwards your API key to signed upload or output URLs, and blocks accidental browser key exposure.

## Install

```sh
npm install @leap-ai/sdk
```

## Browse models and schemas (no API key required)

```ts
import { Leap } from "@leap-ai/sdk";

const leap = new Leap({ apiKey: null });
const model = await leap.publicModels.retrieve("google/nano-banana-3");

console.log(model.pricing, model.input_schema);
```

## Quote, generate, and download a file

Create an API key at [app.tryleap.ai/go/api](https://app.tryleap.ai/go/api?utm_source=github&utm_medium=referral&utm_campaign=leap_js&utm_content=readme_key) and set `LEAP_API_KEY` on your server. API keys require paid credit on your workspace. Failed runs cost `$0`.

```ts
import { writeFile } from "node:fs/promises";
import { Leap } from "@leap-ai/sdk";

const leap = new Leap(); // reads process.env.LEAP_API_KEY

// 1. Check exact price first
const quote = await leap.quotes.create({
  model: "google/nano-banana-3",
  input: { prompt: "A lemon tart on a marble cafe table", aspect_ratio: "3:4" },
});
console.log("Quoted cost (USD):", quote.cost_usd);

// 2. Run and wait for completion
const generation = await leap.generations.run({
  model: "google/nano-banana-3",
  input: { prompt: "A lemon tart on a marble cafe table", aspect_ratio: "3:4" },
});

// 3. Download output bytes without sending your API key
const firstOutput = generation.output[0];
if (!firstOutput) throw new Error("Generation finished without an output file.");
const bytes = await leap.generations.downloadOutput(firstOutput);
await writeFile("tart.jpg", bytes);
```

## Upload images, video, or audio

```ts
import { readFile } from "node:fs/promises";
import { Leap } from "@leap-ai/sdk";

const leap = new Leap();

// Image upload (up to 4 MB)
const image = await leap.files.uploadImage(await readFile("product.png"), {
  contentType: "image/png",
  filename: "product.png",
});

// 3-step video or audio upload (reserve slot -> PUT bytes -> complete)
const video = await leap.uploads.uploadMedia(await readFile("clip.mp4"), {
  contentType: "video/mp4",
  filename: "clip.mp4",
});
```

## Verify webhooks

```ts
import { verifyWebhookSignature } from "@leap-ai/sdk";

await verifyWebhookSignature({
  payload: rawBodyString,
  headers: request.headers,
  secret: process.env.LEAP_WEBHOOK_SECRET!,
});
```

## Handle errors

```ts
import { LeapError, LeapGenerationError } from "@leap-ai/sdk";

try {
  await leap.generations.run({ model: "kling/kling-4.0", input: { prompt: "Ocean waves at golden hour", duration: 5 } });
} catch (error) {
  if (error instanceof LeapError) {
    console.error(error.status, error.type, error.code, error.param, error.requestId);
  } else if (error instanceof LeapGenerationError) {
    console.error(error.generation.id, error.generation.status, error.generation.error);
  }
}
```

## Resources covered

All 35 operations in Leap's OpenAPI 3.1 specification are typed and exposed:

- `leap.publicModels` (`list`, `retrieve`) — no key required
- `leap.models` (`list`, `retrieve`)
- `leap.quotes` (`create`)
- `leap.generations` (`create`, `retrieve`, `list`, `cancel`, `keepOutput`, `wait`, `run`, `downloadOutput`)
- `leap.batches` (`create`, `retrieve`)
- `leap.files` (`uploadImage`, `retrieve`, `delete`)
- `leap.uploads` (`create`, `complete`, `uploadMedia`)
- `leap.characters` (`list`, `create`, `retrieve`, `update`, `delete`)
- `leap.credits` (`retrieve`)
- `leap.webhooks` (`retrieveDefaultSecret`, `verifySignature`, `endpoints.*`, `events.*`)

## Development and OpenAPI drift checks

```sh
npm run generate           # regenerate src/generated/schema.d.ts from openapi/openapi.json
npm run generate -- --fetch # refresh openapi/openapi.json from tryleap.ai and regenerate
npm run check              # drift check + typecheck + dual ESM/CJS build + tests
npm run check:drift:live   # verify openapi/openapi.json matches live tryleap.ai OpenAPI
```

## Links

- [Leap (tryleap.ai)](https://www.tryleap.ai?utm_source=github&utm_medium=referral&utm_campaign=leap_js&utm_content=readme_home) · [Leap Developers](https://www.tryleap.ai/developers?utm_source=github&utm_medium=referral&utm_campaign=leap_js&utm_content=readme_developers) · [Leap SDK docs](https://www.tryleap.ai/docs/sdks?utm_source=github&utm_medium=referral&utm_campaign=leap_js&utm_content=readme_docs) · [API quickstart](https://www.tryleap.ai/docs/quickstart?utm_source=github&utm_medium=referral&utm_campaign=leap_js&utm_content=readme_docs)
- [OpenAPI 3.1 spec](https://www.tryleap.ai/docs/openapi.json)
- Packages: [npm `@leap-ai/sdk`](https://www.npmjs.com/package/@leap-ai/sdk) · [npm `@leap-ai/cli`](https://www.npmjs.com/package/@leap-ai/cli) · [PyPI `leap-ai`](https://pypi.org/project/leap-ai/)
- [Leap Python SDK (`leap-ai`)](https://github.com/leap-ai/leap-python) · [Leap CLI (`@leap-ai/cli`)](https://github.com/leap-ai/cli) · [Homebrew tap](https://github.com/leap-ai/homebrew-tap)
- [Leap Agent Skills (Claude Code, Codex, Cursor)](https://github.com/leap-ai/skills)
- [App Templates (Next.js studio starter)](https://github.com/leap-ai/app-templates) · [Wallpapers AI](https://github.com/leap-ai/wallpapers-ai) · [Ambience (Chrome MV3)](https://github.com/leap-ai/ambience)
- [All GitHub examples](https://www.tryleap.ai/docs/examples/github?utm_source=github&utm_medium=referral&utm_campaign=leap_js&utm_content=readme_examples)
- [Security policy](SECURITY.md) · [MIT License](LICENSE)
