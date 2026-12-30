# AI Features

Google model requests use the Gemini Developer API by default. Set `GOOGLE_AI_ACCESS` to use
Vertex AI via Vercel OIDC in production or Application Default Credentials locally.
See [Google Cloud access](google-cloud.md) for billing checks, setup, and rollback.

AI is used for emoji generation and product automation. Providers can be switched by `AI_PROVIDER`.

## Providers

- Google GenAI SDK: Gemini (text and image output); the retired `imagen-4.0-*` family is still
  reachable only through the legacy `models.generateImages` adapter
- OpenAI SDK: GPT Image (optional)

## Text model selection

The text model used by product automation (smart-create, bulk import, list import from free text)
is configuration, not code. Unset, empty or whitespace-only `GOOGLE_TEXT_MODEL` uses the operator
default `gemini-helium` (decision 2026-12-20). Both `GOOGLE_TEXT_MODEL` and optional
`GOOGLE_TEXT_MODEL_FALLBACK` are trimmed and checked against the same closed, exact-ID allowlist in
`SUPPORTED_GOOGLE_TEXT_MODELS` (`src/lib/services/google-text-model.ts`):

| Allowed ID              | Capability source                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `gemini-helium`         | [Google model documentation](https://aistudio.google.com/docs/models/gemini-helium)         |
| `gemini-3.5-flash-lite` | [Google model documentation](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite) |
| `gemini-2.5-flash`      | [Google model documentation](https://aistudio.google.com/docs/models/gemini-2.5-flash)      |

These model pages document text output and structured outputs. The existing
[generateContent API](https://aistudio.google.com/api-reference/generate-content) JSON path is retained.
Name grammar is **not** capability evidence: embedding, image, TTS, live/audio, unknown models and
unreviewed aliases/suffixes fail closed before SDK construction, even if their name starts with
`gemini-`. Adding another model requires reviewing its documented text-generation/JSON capability,
updating the exact list and adding a positive test; never broaden a prefix regexp instead.
This offline compatibility list does not guarantee current availability, account access or quota;
no model-discovery/network request is made during validation. A rejected setting logs its env name,
`UNSUPPORTED_TEXT_MODEL`, expected capability and supported IDs, never the raw value/key or prompt.
An absent/blank fallback stays disabled; an explicit valid fallback is used only on attempt three.

The resolved model is passed to `models.generateContent({ model, contents, config: {
responseMimeType: 'application/json' } })` and returned as `model` in the service response and the
route body. JSON response mode is requested because the free-tier flash-lite model is less forgiving
with free-form output; the existing parsing (markdown fences, control characters) stays as fallback.

`gemini-2.5-flash` is retained for existing-user compatibility, not as a promise of new-account
access. Its model page documents automatic routing to `gemini-3.5-flash-lite` from December 1, 2026;
operators can explicitly select `gemini-3.5-flash-lite` now without changing the application's default.

## Image model selection

The server selects a model before reserving budget. The client supplies only the product mode.
Both generation routes accept an optional boolean `branded` (default false).

| Request                                        | Gemini model                                                                              | Request token cap              |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------ |
| Ordinary product or category                   | [Nano Banana 2 Lite](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image) | 4,096                          |
| Branded product by name or packaging photo     | [Nano Banana 3](https://aistudio.google.com/docs/models/gemini-nano-banana-3)             | omit the unsupported parameter |
| Explicit legacy override for ordinary requests | `gemini-3.1-flash-image`                                                                  | 32,768                         |
| Personal picture, by text and by photo         | [Nano Banana 2.1](https://aistudio.google.com/docs/models/gemini-nano-banana-2.1)         | omit the unsupported parameter |

A personal picture is made by `POST /api/personal-emoji` only, which is switched off
([ops.md](ops.md#personal-pictures-the-switch-and-the-rollback-age-2098)). No setting and no request changes its model or its provider.

For ordinary requests the first nonempty trimmed value of `GOOGLE_IMAGE_MODEL` or its deprecated
alias `IMAGEN_MODEL` overrides Lite. Unlisted models fail before reservation. No paid fallback.
The admin product picker can attach one optional packaging photo to a named product. It sends a
JPEG up to 384 px with `X-Product-Photo: 1` and base64 `referenceJpeg`. Only this mode accepts
up to 256 KiB of JSON. The server decodes and re-encodes it without metadata before dispatch.
Pending products use their existing name. List OCR is independent of image generation.

### Adapters

Both new models use one square 1K IMAGE candidate without forcing a response format.
Reserve 65,536 output tokens at $30 per million plus bounded input including a 2,240-token
photo allowance. This uses the higher of the model page and models.list output limits.
The reservation is an estimate, not a proven maximum: Google image models have no parameter that
caps the billable output, and the earlier confirmation for `gemini-3.1-flash-image` was withdrawn on
2026-12-14. No `maxOutputTokens` is sent. A call that costs more than its reservation is recorded in
full, keeps its picture and writes `image_call_above_reservation`. The next call is refused only when the month's spending, the
reservations of other calls that are still open and its own reservation together exceed the cap (exactly equal still
passes); one call over its reservation does not stop later calls by itself.
[Standard rates](https://aistudio.google.com/docs/pricing) per million input and thinking tokens
are $0.25 and $1.50 for Lite, $1.50 and $7.50 for Nano Banana 3 and for Nano Banana 2.1. Reconcile against reported usage.
A personal picture always reserves 1,975,536 micro-USD: 6,304 input tokens and 65,536 output tokens at the price of images.
The photo allowance is one constant (`REFERENCE_TOKEN_BOUND`) for the packaging photo and for the photo of a person.

A personal picture has prompts of its own, `emoji-personal-text-v2` and `emoji-personal-photo-v2`. They are
in `src/lib/prompts/personal-emoji.ts` and were chosen in trials against the catalogue. The prompt for a name is in the language of the
request (RU, EN, ES), asks for a short name on a package and for none on loose goods; the prompt for a photo is one, in English. The language
is no part of a press: the same `id` in another language gets the same outcome. The name or the hint stands on one line as one JSON string that is
called data, with control characters as spaces. The longest prompt is 2,073 tokens of our bound (RU; EN 1,657, ES 1,804, photo 1,963) of the
4,064 that are reserved, and below the 2,000 characters that may be sent. A photo is checked as an own photo of an account is, turned upright and
re-encoded without metadata as a JPEG inside 1024 px; only these bytes go to Google and neither they nor the hint are kept. The
answer goes through the present removal of the background and becomes a WebP of 512 px and at most 300 KB. An equal card of the
catalogue refuses a press by name before any payment; a photo is not compared with anything.

`AI_PROVIDER=gpt-image` (with `OPENAI_IMAGE_MODEL` unset/`gpt-image-2.5-flare`,
`gpt-image-2.5-sunburst`, `gpt-image-2`, `gpt-image-1.5`, or any OpenAI `images.generate` model)
currently has **no verifiable fixed per-image price or enforceable hard output-token ceiling**:
OpenAI's `images.generate` API exposes no `max_output_tokens` cap, GPT Image 2.5 token usage is
not bounded by the GPT Image 2 calculator, `gpt-image-2` scales reasoning tokens by quality without
a documented hard maximum, and `gpt-image-1.5` emits uncapped internal reasoning `text_tokens` on
top of approximate per-image estimates (and shuts down 2026-12-01). Accordingly, `AI_PROVIDER=gpt-image`
fails closed **before** reserving budget or constructing the OpenAI SDK (`AiCostUnboundedError` in
direct service calls; HTTP `503` localized `api.aiQuota.unavailable` in `POST /api/emoji/generate`;
the text calls of smart-create and the imports are not affected).

Only models with verified official pricing and a published output limit are dispatched, so
reservations and reconciliation rates stay aligned before any provider call.

### Adapter error classes

The Gemini adapter classifies a `generateContent` response in this fixed order, first match wins:

| Class                | Cause                                                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blocked-prompt`     | no candidates or an empty array; `promptFeedback.blockReason` (or `none`) is in the message                                                                                     |
| `blocked`            | `finishReason` in `SAFETY`, `RECITATION`, `BLOCKLIST`, `PROHIBITED_CONTENT`, `SPII`, `IMAGE_SAFETY`, `IMAGE_PROHIBITED_CONTENT`, `IMAGE_RECITATION`, even when a PNG is present |
| `incomplete`         | any other `finishReason` (including unknown values)                                                                                                                             |
| `no-image`           | no final `content.parts` image part (no content, text only, thought images only)                                                                                                |
| `empty-image`        | missing or empty `data`, or data decoding to zero bytes                                                                                                                         |
| `too-large`          | more than 10 MiB on input or after conversion, or more than 4096 × 4096 pixels                                                                                                  |
| `invalid-png`        | corrupt PNG, a PNG that is not RGB or RGBA, or unrecognizable bytes labelled PNG                                                                                                |
| `unsupported-format` | foreign format or undecodable JPEG/WebP                                                                                                                                         |

The first final image is identified by bytes, not MIME. Sharp validates PNG and converts JPEG/WebP
to PNG before normal background removal and WebP storage. Diagnostics log only allowlisted MIME
and detected format, never arbitrary provider strings. Batch generation uses the same decoder
before its separate JPEG export and keeps the original model bytes for conversation history.

A PNG is accepted only with color type 2 (RGB) or 6 (RGBA). Palette and grayscale files are refused
as `invalid-png` even when they are valid: the feature does not need them, and checking them would
mean validating more of the PNG standard ourselves. A refused paid answer still counts once, is not
stored and causes no further call. For ancillary chunks other than `tRNS`, and for a suggested
`PLTE` in an RGB or RGBA file, our validator does not check order, number or content beyond framing
and CRC. Later processing may use their metadata: for example, the normalizer applies `eXIf`
orientation, so such a PNG is rotated. Sharp may still refuse a file it cannot decode. An unknown
critical chunk is refused.

When a batch resumes, every saved model answer passes the same decoder before anything is requested,
published or saved.

The OpenAI adapter applies the same byte checks to the
decoded `data[0].b64_json`; a response without image data keeps the previous
`No image data from GPT Image` error. Each class is an `Error` whose text contains the class name
and never contains keys or response content. Classes are visible in the server log (through the
existing `console.error` of the callers) and are not exposed in HTTP responses. Exactly one adapter
call is made per generation: there is no fallback to another provider or model.

### Provider unavailability

When the provider itself cannot serve the request, the service throws a typed
`EmojiProviderUnavailableError` (`src/lib/services/emoji-errors.ts`) with `name`,
`code: 'image_provider_unavailable'`, `reason`, `provider` and the resolved `model`. It carries
neither the SDK error nor its message, body, headers or `cause`.

| `reason`      | Recognized from                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `missing-key` | `GOOGLE_GENAI_API_KEY` / `OPENAI_API_KEY` unset, empty or whitespace only. No SDK client is created, so there are 0 SDK calls and 0 uploads |
| `quota`       | HTTP 429, `RESOURCE_EXHAUSTED`, `insufficient_quota`, `rate_limit_exceeded`                                                                 |
| `auth`        | HTTP 401 or 403, `UNAUTHENTICATED`, `PERMISSION_DENIED`, and a Google HTTP 400 whose body carries `API_KEY_INVALID`                         |

The Google SDK reports a status in the message text when its retry layer is active, so
`Retryable HTTP Error: Too Many Requests` and `Non-retryable exception Unauthorized|Forbidden sending
request` are recognized as a fallback for a missing numeric status. Everything else keeps the previous
error and the previous HTTP response: a plain 400 / `INVALID_ARGUMENT`, a 500, a network failure, an
invalid model id (a configuration error naming the variable) and every error class above. There is no
retry of our own and no fallback to the other provider or model.

What a caller sees:

- `POST /api/emoji/generate` answers **503** with
  `{ "error": "AI image generation is unavailable right now (provider quota or API key). Pick a regular emoji instead.", "code": "image_provider_unavailable" }`.
  The admin UI shows that `error` text in its existing alert; no UI code changed. Any other
  generation failure still answers the previous 500 `{ "error": "Failed to generate emoji" }`.
- `POST /api/products/smart-create` and the imports never generate a picture, so they are not
  affected: a product without a picture shows the neutral placeholder.

Server logs of a generation failure carry an allowlisted record only — error class, `reason`, HTTP
status, provider and resolved model. The class is read from the typed error the service raises
(`EmojiProviderUnavailableError`, or the FR-3 / `configuration` kind of `EmojiImageGenerationError`);
an error the service did not create has no class of ours and is reported as `Error` with its HTTP
status if the SDK exposes one. The class is never guessed from a substring of a message, so an
upstream error that happens to say "blocked" stays a plain failure. The raw SDK message, body,
headers and `cause` are never passed to `console.error` for a generation failure, and the HTTP body
never carries them either.

A failure outside image generation is not classified as an image-generation failure. Text route
outer catches and text quota compensation log only allowlisted error codes, never raw SDK/Prisma
errors, prompts, response bodies or keys. Image generation keeps its existing separate allowlisted
classification.

### Prompt variants and metadata

`src/lib/prompts/emoji-generation.ts` includes a branded prompt (`emoji-brand-v2`) for distinctive colors, shape and large lettering. The ordinary template has two variants of the two white-field
lines. The Google path renders `emoji-image-v2` (`lots of white padding` and `isolated
on pure white background (#FFFFFF)`); the OpenAI path renders `emoji-image-v2-transparent`, which
replaces both lines with `generous transparent padding, no background colour or fill` and `isolated
on a fully transparent background`. `promptVersion` and `cacheKey` follow the variant actually used;
the upload path is unchanged.

Every prompt for a picture of a product, a personal one too, has one line (`OBJECT_ONLY_LINE`) that forbids a face, limbs and
a character look: only the avatar of a profile may have a face. It came with version 2 of all five. With a name of 120 and a
description of 500 characters the longest prompt is 2,609 tokens of our bound (ordinary), 2,645 (transparent) or 2,799 (branded)
of the 4,064.

## Comparing image providers

Price snapshot **2026-10-04**. Every row links the official page the value was read from; a value
that is not in the research snapshot and was not read from such a page is written as
_unconfirmed (2026-10-04)_ rather than estimated. Google prices are per 1000 images at 1K resolution
and cover image output only; input tokens are billed separately and are not in these numbers.

| Model                                                        | Price per 1000 images at 1K                                                                                                                                                                                                                                                                                                           | Transparent background                                                                   | Limits (scope)                                                                                                                                                                 | Free image API tier                                                                                            | Status and shutdown                                                                                           | Source                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gemini-3.1-flash-lite-image` (Google, **ordinary default**) | Standard **$33.60** ($0.0336 per image, image output $30 per 1M output tokens); Batch **$16.80** ($0.0168, $15 per 1M). Input tokens are billed separately; their rate is unconfirmed (2026-10-04). For current reservation rules see Image model selection above                                                                     | No — white background only in the prompt, background removal would be a separate feature | Per project, not per API key; IPM applies to Nano Banana models, the numeric value depends on the project tier and is not published; Tier 1 requires an active billing account | No — pricing page shows Free Tier "Not available" for input and output                                         | Stable, **no announced shutdown date**                                                                        | [pricing](https://ai.google.dev/gemini-api/docs/pricing), [image generation](https://ai.google.dev/gemini-api/docs/image-generation), [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits), [models](https://ai.google.dev/gemini-api/docs/models)                                                                                                                      |
| `gemini-3.1-flash-image` (Google, **legacy override**)       | Standard **$67.00** at 1K ($0.067 per image; $0.045 at 0.5K, $0.101 at 2K, $0.151 at 4K; image output $60 per 1M); Batch **$34.00** at 1K ($0.034). Input $0.50/1M, text/thinking $3.00/1M; `candidateCount: 1` and combined `maxOutputTokens: 32768` ceiling confirmed                                                               | No, same as above                                                                        | Same per-project IPM scope; not published as a fixed number                                                                                                                    | No — Free Tier "Not available"                                                                                 | Stable, **no announced shutdown date**; Google recommends it as the `imagen-4.0-*` replacement                | [pricing](https://ai.google.dev/gemini-api/docs/pricing), [image generation](https://ai.google.dev/gemini-api/docs/image-generation), [rate limits](https://ai.google.dev/gemini-api/docs/rate-limits), [billing bounds confirmation](https://discuss.ai.google.dev/t/gemini-3-1-flash-image-generatecontent-enforceable-billing-bounds-for-six-inline-images/187561)               |
| `gpt-image-2.5-flare` (OpenAI, **default**)                  | No official per-image price. Token rates per 1M: image output **$30** (Batch $15), image input **$8** (text input **$5**); both input rates in Batch are unconfirmed (2026-10-04). The docs state that GPT Image 2 calculator output does not estimate GPT Image 2.5 consumption, so a per-image figure must be measured from `usage` | Yes — `background: 'transparent'` with PNG output                                        | Per organization and usage tier: IPM **5** (Tier 1), 20, 50, 150, 250; a paid purchase on Tier 1 is unconfirmed (2026-10-04)                                                   | No — the docs state the free tier is not supported and ask for a credit balance (research snapshot 2026-10-04) | Stable, **no announced shutdown date**; replacement recommended for the retired GPT Image 1 models            | [model page](https://developers.openai.com/api/docs/models/gpt-image-2.5-flare), [pricing](https://developers.openai.com/api/docs/pricing), [image generation guide](https://developers.openai.com/api/docs/guides/image-generation), [rate limits](https://developers.openai.com/api/docs/guides/rate-limits), [deprecations](https://developers.openai.com/api/docs/deprecations) |
| `gpt-image-1.5` (OpenAI)                                     | unconfirmed (2026-10-04) — the research snapshot records no price for this model                                                                                                                                                                                                                                                      | Yes, the same `background` parameter — unconfirmed (2026-10-04) for this model           | Same per-organization IPM scope — unconfirmed (2026-10-04) for this model                                                                                                      | No, as above — unconfirmed (2026-10-04) for this model                                                         | Deprecated 2026-06-02, **shutdown 2026-12-01**; replacement `gpt-image-2.5-sunburst` or `gpt-image-2.5-flare` | [deprecations](https://developers.openai.com/api/docs/deprecations), [pricing](https://developers.openai.com/api/docs/pricing)                                                                                                                                                                                                                                                      |

Retired for reference: the whole `imagen-4.0-*` family (including `imagen-4.0-generate-001` and
`imagen-4.0-fast-generate-001`) was released 2025-06-24 and **shut down 2026-08-17**, with
`gemini-3.1-flash-image` as the recommended replacement — source
[Gemini API deprecations](https://ai.google.dev/gemini-api/docs/deprecations).

A value marked _unconfirmed (2026-10-04)_ is not in the AGE-347 research snapshot
(`research/AGE-347-imagen-migration.md` and `image-api-research-poco-2026-10-04.txt`) and was not
read from the official page while this comparison was corrected; no provider API was called. Check
such a value on the page in its Source column before using it in a decision.

No permanent free image API exists on either side. A Google AI Pro subscription is a separate thing
from API billing: the plan page advertises "$10 in monthly Google Cloud credits from Google Developer
Program" ([plans](https://one.google.com/about/google-ai-plans/)), while the API billing page states
that eligible Google Cloud credits are consumed only after a positive Prepay balance exists
([billing](https://ai.google.dev/gemini-api/docs/billing)). At the Lite price $10 of image output
would be about 297 images — that is arithmetic, not a quota, and whether those credits can be used
for this project is unconfirmed. ChatGPT subscriptions are billed separately from the OpenAI API and
do not pay for server-side API calls.

## Known limitations

- **No transparent background on Google.** The Gemini image models have no transparent-background
  parameter; the image generation guide asks for a white background in the prompt, which is what the
  Google prompt variant does. Emoji from the Google branch therefore carry a white field.
  Background removal is deliberately out of scope for this change.
- **No free image API tier** on either provider (see the table), so generation always costs money.
- **Google response filtering.** A blocked or filtered response is a soft failure: the adapter turns
  `finishReason` and `blockReason` into named error classes instead of retrying, and the product
  keeps the neutral placeholder.
- **Route limits are not provider admission control.** `POST /api/emoji/generate` allows 20 requests
  per hour per user; OpenAI Tier 1 allows 5 images per minute for the whole organization, so
  concurrent load can return 429 from the provider. Shared budget, queueing and concurrency are a
  follow-up before a real multi-user launch.
- **The Google key has no image quota yet.** The key in production answered `429` on both paid probe
  attempts, so the project most likely has no billing or no image quota for it. Until the operator
  enables billing, the Google branch cannot generate: the generate route answers the 503
  `image_provider_unavailable` body and products without a picture show the neutral placeholder.
  The live response of the Lite branch was therefore never observed in that probe.
- **Time.** One HTTP request per generation, without a retry, ended after 50 seconds
  ([the one door](#the-one-door-of-picture-calls)).

## Switching, rollback and the paid probe

Switching:

1. Pick the model and check its id against the grammar above.
2. Set `GOOGLE_IMAGE_MODEL` or `OPENAI_IMAGE_MODEL` in the Vercel environment (see `docs/ops.md`).
3. Redeploy. No code release is needed.
4. Generate one emoji manually and read the server log: success, or a named adapter error class.

Three different actions, not interchangeable:

1. **Roll back the configuration** — before any env change, write down the previous values and whether
   each of `AI_PROVIDER`, `GOOGLE_IMAGE_MODEL`, `IMAGEN_MODEL` and `OPENAI_IMAGE_MODEL` was present
   (no secrets). To roll back, restore exactly those values and redeploy.
2. **Return to the default** — delete the override variable and redeploy. This is not a rollback: it
   lands on the ordinary Google default, `gemini-3.1-flash-lite-image` (`AI_PROVIDER=gpt-image` fails closed
   before dispatch).
3. **Roll back the code** — revert the squash commit and redeploy. That restores the previous
   `imagen-4.0-generate-001` default, which Google has already retired, so it does not promise a
   working generation path.

### Paid probe result (AC-12)

Probe harness and dry run: `~/.local/share/dev-harness/artifacts/AGE-347/probe/` (`probe.ts`,
`README.md`), log `probe-log-dry-run.json`, console transcript `probe-dry-run-console.txt`, both
against the branch SHA recorded in the log manifest.

- Dry run (fake transport, synthetic key, no paid call): **PASS** for both providers — one attempt
  each, one HTTP request per attempt (no retries), real SDK request bodies matching FR-1/FR-8,
  all negative controls rejected, synthetic marker absent from the log
  (`probe-log-dry-run.json`, `probe-dry-run-console.txt`).
- Paid run, OpenAI `gpt-image-2.5-flare`, 1 of 3 attempts: **PASS**. 1024x1024, alpha channel,
  0 of 8176 opaque border samples, no near-white opaque pixels in the mid ring, 32.8% opaque pixels
  as the subject, 867 374 bytes in 11.2 s, `returnedModel = gpt-image-2.5-flare`,
  `promptVersion = emoji-image-v1-transparent`, sha256 `bd1d747c…` (`probe/out/probe-log.json`,
  `visual/probe-openai-1.png`, `visual/probe-openai-1-on-magenta.png`). Inspection on the magenta
  backdrop confirmed transparency around the silhouette and no white plate or painted checkerboard.
  The harness recorded `FAIL-image-validation` for this attempt because of its own
  `no-plate-in-mid-ring` heuristic, which is not part of the spec: it measured 18.9% opaque at the
  0.18 inset while the subject is large (bbox y 121-919) and crosses that ring. Every criterion the
  spec does list passed. Cost: **not measured** — the response carried no recorded `usage` block.
- Paid run, Google `gemini-3.1-flash-lite-image`, 2 of 3 attempts: **FAIL without generation and
  without a charge**. Both `generateContent` calls answered `429 Too Many Requests` in ~260-280 ms;
  the model itself exists (`GET models` → 200). Per protocol a 429 is an unclear outcome, so the
  Google run was stopped there. The Google attempt wrote no artifact: `probe/out/probe-gemini-1.png`
  is the dry-run fake-transport image (23 102 bytes, sha256 `22396318…`), not a Google generation.
- The probe is **closed**: the operator decided on 2026-10-04 not to enable Google billing, not to
  change the Vercel environment and not to run further live probes. The Google `generateContent` path
  therefore stays unproven against the live API, and mocks in the test suite are its evidence.

## Implemented flows

- Emoji generation: `POST /api/emoji/generate`
- Bulk import: `POST /api/products/bulk-import`
- Smart create: `POST /api/products/smart-create`, and for a family list `POST /api/family/lists/:listId/products`
- Import list from free text: `POST /api/lists/import-text`, and into a family list `POST /api/family/lists/:listId/import`

## Service boundaries

- Text/product automation lives in `src/lib/services/ai-products.ts`.
- Emoji image generation and the steps around an upload live in `src/lib/services/emoji-assets.ts`;
  the UploadThing upload itself lives in `src/lib/services/emoji-upload.ts`.
- Image provider adapters (legacy Imagen, Gemini `generateContent`, OpenAI, response classification)
  live in `src/lib/services/emoji-image-adapters.ts`.
- Provider unavailability (`EmojiProviderUnavailableError`, its classification and the allowlisted
  log record) lives in `src/lib/services/emoji-errors.ts`.
- Route handlers are responsible for auth, request validation, rate-limit checks, service calls,
  and HTTP responses.
- Internal self-HTTP between route handlers is avoided.
- What happens to a typed product name is decided only in `src/lib/product-choice.ts`; see
  "Existing cards before paid AI" below.

## Prompt style (current)

Emoji icons are generated in a flat, clean, vector-like style. The emoji prompt is centralized in
`src/lib/prompts/emoji-generation.ts` and versioned: `EMOJI_GENERATION_PROMPT_VERSION`
(`emoji-image-v2`) for Google and `EMOJI_GENERATION_TRANSPARENT_PROMPT_VERSION`
(`emoji-image-v2-transparent`) for OpenAI. See "Prompt variants and metadata" above.

Text automation prompts use `AI_PRODUCTS_PROMPT_VERSION` from
`src/lib/services/ai-products.ts`. AI responses include prompt metadata where it is useful for
debugging or cache strategy.

## Existing cards before paid AI

A typed name meets the catalogue before it meets the AI. `decide()` in `src/lib/product-choice.ts`
is the only table of what is used, offered, created or paid for; `smart-create` and `import-text`
call it, and the interface only draws the answer.

- The search (`src/lib/services/product-search.ts`) covers shared products, their variants and the
  user's own private products, in any word order, and gives every card a class: `exact` (the same
  words), `words` (every typed word is in the name) or `fuzzy` (`pg_trgm` similarity). Synonyms and
  Spanish words come from the word groups in `src/lib/product-synonyms.ts`, Spanish names from the
  `nameEs` column and `src/i18n/catalog-es.json` (see [localization.md](localization.md)).
- One `exact` card for the person's own words is used without a question. Any other match stops the
  creation until the person takes a card or rejects the shown ones. An `exact` card cannot be
  rejected: the person renames.
- In a family list the same steps look at the shared products and those of the family instead, never
  at a private one. The membership and the list are checked immediately before each paid request, see
  "The last check before a paid call" below.
  This holds for the import too: for the cards it finds or a person picks, for the catalogue the AI is
  shown and for a card the AI names.
- A failed search is an error (`503`), never "nothing found".
- The AI gets a name only when no card is left: in `smart-create` after the person's confirmation,
  in `import-text` for all remaining lines in one call. What it returns is a draft (names and a
  category). The draft is searched again and, in the import, created only after the person has seen
  and confirmed it. An `existingProductId` from the model is also only an offer.
- A confirmation names the product and the rejected card ids. It stops working when the name changes
  or a new card appears.
- The last search and the creation run in one transaction under a lock, so two equal requests
  cannot both create the product.

The AI is not asked for an emoji and an emoji in its answer is ignored. New products and variants
store an empty `emoji`; old values stay in the column and are not returned by the API or shown.

### Reading the lines of an import

`src/lib/import-lines.ts` reads the lines for the window and for the route, so the preview shows what
the route will do. The word lists are closed and live in `src/lib/import-words.ts`; the units of a
quantity are in `src/lib/product-name.ts`. No rule calls the AI. The table of examples is
`src/lib/import-examples.test.ts`.

- A line is read once. A quantity, a bracket, "to taste", a misread number or a link is a range of the
  line, and the name and the note are put together from ranges, so every word and number of the line
  is in one of them once, in the written order (`src/lib/import-lines.property.test.ts`; for the stored
  rows `src/app/api/lists/import-text/import-kept.integration.test.ts`).
- A quantity goes to the note as it is written; nothing is corrected. A lone `|` after a number, usually
  the letter "l" misread from a picture, belongs to the quantity ("2 |"). A row that may be misread is
  marked, never repaired. A number with letters for digits ("5OO g", `src/lib/import-misread.ts`) stays
  among the words whole. A number with a word that is no unit ("500 r") is not marked: it looks the same
  as "7 Up".
- Any number may also be a part of the name ("7 Up", "coffee 3 in 1", "chocolate 70%"), and only the
  catalogue knows. A line with up to four quantities has several names (`readings`): with its numbers and
  without them. All are looked for (`searchNames`), and the first exact card wins, the name with more
  numbers first: "Diet 7 Up 2 l" is "Diet 7 Up" when there is such a card. There is no list of brands. The
  order is the same for a line, for a part of it, in the preview and in the route. Without an exact card
  the most alike name is offered first.
- Nothing the person typed is lost when a row is written (`noteFor`). It depends on the names the product
  may be shown with, in every language and with its variant:
  - The line is literally every one of the names, case and accents aside ("7 Up"): there is no note.
  - Else, one has a digit, or the line was not read: nothing is taken out and the note is the whole line.
    "Milk 1 200 ml" on "Milk 1" is not "200 ml", "7 Up 500 ml" on "7 Up" keeps all of it, and "Omega 3"
    keeps its own beside the Russian "Омега 3".
  - Else, what is left of the line without its quantities must be, word for word, one of the names
    (synonyms count as in the search), or the animal of a cut; then the note is the rest of the line in the
    written order. With another word it is the whole line. A recognized quantity is always in the note,
    also one in words that a name has in one language ("half a cup" of "Milk half a cup"): the list may be
    read in another.

  So a repeat of the name in the note is possible, and so is a word too many ("pinch" of "Door pinch
  guards"). An amount that the word lists do not know ("a couple") and that only one language has in the
  name is not recognized; master is not better there. The one place where the import writes a row (`write`
  in `writePlan`) makes the note from the text itself.

- What the AI adds stands behind that note. The window sends it back as the `note` of a choice; what the
  line already says is dropped from it, a number only with all its signs. The answer has it alone in
  `addition` and with the quantities in `note`, the only field an older window knows; a window that gets
  no `addition` sends the `note`. An addition above 500 characters is refused with a message before
  anything is written, by the window and by the route; the line itself has no limit but that of the text.
- Nobody can tell whose quantity it is when the AI finds several products in a line, or when a line of
  several products has a piece without a name ("Milk 2 l; 500 g, Sugar"). Then each product has the whole
  line in its note (`shared`), whatever way it is written and also when only one is confirmed, and the
  window says so on the row. In any other divided line each product keeps its own piece.
  - The window never sends a note that decides this. For a product that cannot be read without its line it
    sends the line, once, and the number of the product (`part` of a choice); the route reads the line again.
    For a division by the AI it sends back the mark `divided` of the answer. `single` is not that mark: a
    person sets it with "this is one item". A window from before the marks sends neither and is accepted.
  - The words of a line the AI divided name all its products together. So a card with exactly these words
    is never added for one of them: the confirmed draft is, and without a draft the card is only offered.
  - An edited row is a line of its own, and its new text is what counts.
- A list marker is taken off at the start of a line only. Inside it "2." may be a quantity: "2. 5 kg Sugar"
  is sugar with the note "2. 5 kg". The card is looked for without the number.
- A line with several names ("salt, sea") is divided only while the catalogue has no exact card for all of
  it. The rule is in `src/lib/import-search.ts`, for the route and for the preview. The preview asks
  `GET /api/search` about such a line (all its names) and about no other before the confirmation;
  without an answer it says that the division is not final, and a hint for a part does not divide the line. So a row that is one line shows the name
  without its numbers ("Up Zero — 7, 500 ml") until it is imported or edited.
- Accepted limits. A piece that is only a number and a unit belongs to its neighbour ("milk, 2 bottles"),
  also when a product has such a name ("Milk; 7 Sticks"): on a line of its own the person takes its card. A name with
  numbers that is not typed to its end takes the exact card of the shorter name, with the line in the
  note: "Omega 3 6 500 g" is "Omega 3" with that note, not a question about "Omega 3 6 9".
- A line above 1,000 characters is not read, only divided into its parts, up to the 2,000 characters the
  route accepts. A text above 20,000 characters is not reviewed: the window asks to shorten it.
- "Ingredients only" (`readIngredients`) leaves out headings, steps, times, temperatures and servings.
  A line the rules are not sure about stays in and is marked, also one too long to be read. The route
  does not know the switch: it gets only the rows the person left in.
- When the text is changed after the preview, `src/lib/match-lines.ts` finds the former line of each
  line by order and neighbours, and the decisions stay with it. If the text does not tell which of
  several equal lines is gone, one decision is kept and the row is marked.
- A temperature or a time without a letter ("180°") is shown as left out and is never sent. So is a line
  with a number or a sign but no product ("2 |", "500 g"); it is marked, and the person edits it, takes a
  card for it or moves the quantity to its product. A line that only separates ("---") is not shown.
- A single name above the heading of the ingredients may be the title or a product: it stays in, marked.
- A cut of pork, beef or lamb (`CUTS`) without an exact card for the typed words gets the exact card of
  the animal with the cut, usually a variant, else the animal with the cut in the note (`noteFor`).
  Poultry, offal and minced meat are products of their own and are not in the list.

### Repeating an import

Until the person confirms the preview, the window sends nothing to the import. After that an import
goes in steps: the rows left in first, then one step for every action of the person on the
lines that are still open. The window gives each step an id and repeats a step without an answer
under the same id. Another content or a new action is a new step.

What a step has done is in the table `import_requests` (`src/lib/services/import-request-store.ts`),
so every server instance gives the same answer, also after a restart. Redis and the memory of an
instance take no part in this; Redis is used only for the hourly limit.

The order is: age of the id and fingerprint, search, write, AI parse of the remaining lines, answer.

- **Write.** The row of the step appears in the same transaction as the list rows and products. A
  concurrent copy waits for that transaction and takes its result, or writes itself after a rollback.
- **Parse.** `parseStartedAt` is set by exactly one copy right before the first request to the
  provider, after the daily quota and the monthly budget have agreed. The hourly limit is asked last,
  in the short transaction that sets the mark: copies wait for it, so a step takes one unit at most,
  and a refusal leaves the step unclaimed. No transaction is open during the call.
- **One paid request.** After an attempt that may be billed (503, other 5xx, timeout, broken
  connection) there is no further attempt and no fallback model. Only refusals that are surely not
  billed and temporary (429) are tried again, up to three attempts. Once the call was started and
  there is no result, the first answer and every repeat are the same: `200`, the added lines, and
  `unknown` for the rest, also when nothing was added. Nothing clears the mark: only a new step
  ("Recognize again" in the window) may pay again.
- **Answer.** An answer is stored as final when no line needed the AI or its result is stored. An
  answer with a refusal or an unknown outcome is not final: a repeat makes the one call as soon as
  the refusal is gone.

| State of the step       | A repeat or a copy                                             |
| ----------------------- | -------------------------------------------------------------- |
| no row                  | starts anew                                                    |
| written, AI not called  | names what was added, makes the one AI call, writes nothing    |
| call started, no result | names what was added, the rest is `unknown`; no call, no write |
| result stored           | builds the same proposals from it; no call, no write           |
| final answer stored     | returns it                                                     |

The row does not depend on the items and products it names: a list row that the person has removed
does not come back, however often the step is repeated. A new import may add it again.

The same id with another list, line, part, card, "one product", mark of a division, note, confirmation or draft is refused
(`409`) before anything is searched or written. An id older than 24 hours is refused too, before the
table is read. A row lives 48 hours, because the clock of the window may be wrong by up to 24 hours
in either direction. Every new step deletes at most 100 expired rows of any user, skips the ones
another import is deleting, and goes on if that fails.

A user with 1000 live rows, or with 16 MB stored in them, gets `429` for a new step before any
search, write or AI call; repeats of accepted steps pass. The 16 MB are a soft threshold checked
when a step is accepted. One press takes about 1 KB.

The window never repeats a paid parse by itself, only when the person presses the button.

**Into a family list** the steps are the same (`src/lib/services/import-list-request.ts`), and
`src/lib/family/import.ts` says whose list it is:

- The fingerprint also covers the operation, the family, the list and `joinedAt` of the caller. A
  person who left and joined again gets `409` for an old step, not its stored answer.
- The membership and the list are asked for before a stored answer is returned, under the lock before
  the write, before every request to the provider, after the AI answered and before its result is
  stored, and once more as the last statement before any answer. A refusal is the whole answer:
  nothing of the step is told.
- An answer with proposals of the AI is stored as final in a short transaction under the locks of the
  family, which proves that the membership is the same one and the list is open. Completing the list,
  leaving and a removal take the same locks, so each comes before the save, which is then refused, or
  after it. The transaction begins after the call to the AI has ended.
- The rows, the products, the events of the journal and the row of the step are one transaction
  under the lock of the family. No notification is made.
- A completed list takes nothing. When it was completed after the step had written, the answer names
  what was added and the lines that needed the AI are `unavailable`; that answer is not stored as
  final. The same is said when the list was completed after an answer with proposals was stored: the
  row stays as it is, and each repeat asks for the list and leaves the proposals out. A step that has
  nothing but proposals is refused with `LIST_COMPLETED`. No repeat calls the provider.
- A line whose note, with the line itself, would exceed 1,000 characters refuses the step before the search.

## Rate limits and daily budget

AI endpoints use `checkRateLimit` with the in-memory fallback or Upstash Redis when configured.
Without Upstash these hourly limits are counted per server instance and reset on a cold start, so
on their own they do not bound spend:

- `POST /api/emoji/generate`: `ai:emoji-generate:<userId>`, 20 requests/hour
- `POST /api/emoji/upload`: `ai:emoji-upload:<userId>`, 40 requests/hour
- `POST /api/products/bulk-import`: `ai:bulk-import:<userId>`, 10 requests/hour
- `POST /api/products/smart-create`: `ai:smart-create:<userId>`, 20 requests/hour, shared with
  `POST /api/family/lists/:listId/products`
- `POST /api/lists/import-text`: `ai:import:<userId>`, 10 AI calls/hour, shared with
  `POST /api/family/lists/:listId/import`

`smart-create` and `import-text` count a request only when it is about to call the AI. A request
answered with existing cards, or with a question to the person, uses neither the hourly limit nor
the daily or monthly budget. With Redis configured, one `checkRateLimit` call waits for it at most
one second and then counts in the memory of the instance.

Text operations and image attempts share a daily budget per user, stored in PostgreSQL
(`ai_usage_counters`, `src/lib/ai-quota.ts`) across every instance, with or without Upstash.
A text unit is one **successful logical operation**, including all service retries, fallback and AI
response parsing. `src/lib/text-ai-call.ts` reserves once before calling the service and compensates
once if that operation throws, including parse failures. A successful AI result stays charged if
subsequent persistence or route validation fails. A picture costs one unit from its taking, whatever its end. The
unit goes back only when the last check below ends the call, or the wait before the sending was too long; an operation that fails before the
sending, as without a key, costs no money and keeps the unit.

The text service's total retry/fallback budget is 30 seconds; all three text routes export
`maxDuration = 60`. Exhausted temporary availability is HTTP 503 with `Retry-After: 60` and a
localized overload message (`api.aiText.unavailable`). The existing list import modal renders the
message inline and preserves the text for retry. Hourly throttles remain unchanged.
`import-text` is the exception: it makes at most one request that may be billed and reports a lost
outcome on the lines instead of a `503`, see "Repeating an import".

Compensation is a single atomic conditional decrement of the captured user's original UTC day,
with `count > 0`, in one private catch; there is no public repeatable refund operation and no DB
transaction spanning the provider call. Failed reservations never refund. Process death or DB
outage can conservatively retain a unit; ambiguous compensation is never blindly retried.
See `docs/ops.md` for operational handling.

### The last check before a paid call

The reservations wait for the database, and the right to the call may end meanwhile. A caller whose
right can end gives `beforeOperation` to `runTextAiCall` or `runImageAiCall`. It is asked after the
month and the day were reserved, right before the operation, and no transaction is open then or
during the call. Only the products of a family and the import into a family list use it:

- a text, that of an import too, asks for the same membership and an open list that the member sees;
- a picture asks, in one statement, for the same membership and for the product, which must still be
  of that family and wait for a picture.

When it refuses, by an error or by an answer, the provider is not called:

- the daily unit goes back once, also that of a picture, because no attempt was started;
- the month is settled with 0 and not with a cautious estimate;
- the attempt of the product is free again (`pending-emoji-request.ts`);
- the refusal is the answer: a `FamilyError` as it is, and `404` for a product that does not wait.
  A failure of this accounting is logged as a code and keeps the unit or the ceiling; it never turns
  the refusal into a call. For a picture the step is repeated once and recognises what it has done; for a text it is not
  repeated.

An import into a family list asks once more after `claimParse`, because the claim is a wait too. When
the right ended in it, the provider is not called and the state is:

| What                         | After the refusal                                           |
| ---------------------------- | ----------------------------------------------------------- |
| daily unit                   | given back                                                  |
| month                        | settled with 0                                              |
| hourly attempt of the import | stays used: that limit cannot give a unit back              |
| `parseStartedAt`             | stays set, without a result; the claim is never released    |
| a repeat of the step         | refused, or `unknown` if the list may be used; never a call |

The mark does not tell a later copy whether the provider was asked, so it is read as if it was. Only a
new step may pay again.

A text is tried again after a temporary failure of the provider. `beforeRetry` of
`generateGoogleText` asks the same question after the pause, before each further request. A refusal
there ends a started call: the unit goes back as for any failed text, and the requests already made
are estimated as ever. After a call the result is checked again before it is stored or shown; for a
picture also right before its upload and again after it. An upload that has begun is not undone.

Without these options, so for every other route, the order, the accounting and
the number of queries are those described above.

Units by route:

| Route                                     | Auth  | Units                                                           |
| ----------------------------------------- | ----- | --------------------------------------------------------------- |
| `POST /api/lists/import-text`             | user  | 1 for all lines without a card together; 0 when there are none  |
| `POST /api/products/smart-create`         | user  | 1 for a confirmed name without a draft; 0 otherwise             |
| `POST /api/admin/products/pending-emoji`  | user  | 1 for the picture of a product from the user's own offer        |
| `POST /api/family/lists/:listId/products` | user  | as `smart-create`, from the same counter of the caller          |
| `POST /api/family/lists/:listId/import`   | user  | as `import-text`, from the same counter of the caller           |
| `POST /api/family/products/picture`       | user  | as `pending-emoji`                                              |
| `POST /api/emoji/generate`                | admin | 1 for the image                                                 |
| `POST /api/products/bulk-import`          | admin | 1 for successful analysis of the whole batch (retries included) |

Limit per role, read on every request (`AI_DAILY_CALLS_PER_USER` for users,
`AI_DAILY_CALLS_PER_ADMIN` for administrators):

- unset, empty or anything other than a plain non-negative integer up to 9007199254740991 (`abc`, `-1`, `1.5`): the default,
  30 for users and 300 for administrators. These defaults are conservative placeholders, not a
  product decision
- `0`: paid AI is off for that role; the route answers `403` and makes no provider call
- `N > 0`: at most `N` units per UTC calendar day; once they are used the route answers `429` with
  `Retry-After` until the next UTC midnight

Outcome of a reservation, by stage:

1. Before the first (or only) paid call of a request: `403` (off), `429` (the day is used up) or `503`: busy or the month is
   used up, with a code ([below](#busy-and-used-up)), or the budget cannot be read (database error, migration not applied). No provider call is made and
   nothing is written by the AI step. In import-text the lines that already have an exact card are
   committed before that step, so they stay added and only the remaining lines report the refusal.
2. After a paid text analysis there is no second paid stage: a picture is made only when a person
   presses its button (`pending-emoji`), as a separate request with its own reservation.

## The one door of picture calls

Every paid picture call of every route goes through `runImageAiCall` (`src/lib/image-ai-call.ts`), and only that uses the account in
`src/lib/image-ai-account.ts` (AGE-2098, tables in [data-model.md](data-model.md#the-account-of-picture-calls)). **At most one picture call
runs on the whole site.**

1. **Taking**, one transaction in `READ COMMITTED`, all or nothing: the place for two minutes by the clock of the database, the next row of the
   record, the reservation of the month, one daily unit and, for a personal picture, one attempt. Locks are taken in one order:
   `users` row, place, record, attempt, month, daily counter. The UTC month and day are those of the moment after the lock of the place.
2. **The last question** (`beforeOperation`). A refusal, or more than 60 seconds since the taking, cancels the call: nothing was sent, 0 is
   recorded, the unit and the place go back.
3. **One request of at most 50 seconds**, then it is aborted. `maxDuration` of the four routes is 60, so a call cannot outlive its place.
4. **Recording**, one transaction by `callId`: the reservation leaves the month in which the call was taken, the cost is added, the row, the
   attempt and the draft are written, the place becomes free if this call still holds it.

| End of a call to Google                                                       | Recorded cost                   | Attempt of a personal picture |
| ----------------------------------------------------------------------------- | ------------------------------- | ----------------------------- |
| nothing was sent: no key, a refusal of the last question                      | 0, `cancelled`                  | given back                    |
| an HTTP answer 4xx or 5xx                                                     | 0, `settled`                    | given back                    |
| HTTP 200 whose report proves the whole cost, with or without a usable picture | the reported usage, `settled`   | counted                       |
| HTTP 200 without any reported count, for a blocked prompt without candidates* | 0, `settled`                    | counted                       |
| HTTP 200 otherwise, a broken connection, 50 seconds passed, the function died | the full reservation, `unknown` | counted                       |

\* Its `blockReason` must be one that the SDK lists, and not `BLOCKED_REASON_UNSPECIFIED`.

This is [Google's own table](https://ai.google.dev/gemini-api/docs/billing#am-i-charged-for-failed-requests) and holds for no other
provider: there only a refusal for access or quota is free, and every other end costs the full reservation. Nothing is ever released by time.

- **What proves a cost.** [Google's reference](https://ai.google.dev/api/generate-content#UsageMetadata), read on 2026-12-26, says of
  `totalTokenCount`: "Total token count for the generation request (prompt + tool-use prompt + thoughts + response candidates)". It does not say
  when a count is left out; in the types of `@google/genai` every count is optional, so each may be missing. A report of a picture model proves
  the cost only when all of this holds:
  - every count that is present is a safe non-negative integer; the total and a positive prompt count are present;
  - the total equals that sum. Only then a count that is left out is 0. A lower or a higher total proves nothing;
  - a breakdown (`promptTokensDetails`, `toolUsePromptTokensDetails`, `candidatesTokensDetails`, `cacheTokensDetails`) that is present is a list of
    such integers, and its sum is not above its count. It may leave tokens out;
  - `cachedContentTokenCount` and `initialPromptTokenCount` are not above the prompt. A cache lowers no cost: the whole prompt has the full rate;
  - `serviceTier` is absent, null, unspecified or standard, in any case of letters and also with the prefix `SERVICE_TIER_`; `trafficType` is
    absent, null, unspecified or `ON_DEMAND`. Ours are the rates of the standard tier on demand, so any other value, also an unknown one, proves
    nothing;
  - the breakdown of the candidates agrees with what came. Beside pictures it names for anything but `IMAGE` no more than the tokens that the
    pictures leave; beside texts it names nothing but `TEXT`;
  - every part that came has a **listed shape**. A final picture: only `inlineData` with an `image/` type and data. A final text: only a `text`
    that is not empty. Beside them only `thoughtSignature`, `thought: false` and fields that are null may be there. Everything else, also a field
    that we do not know, a second kind of content in the same part, or a candidate of another shape, proves nothing. One candidate without
    content, or whose content has no `parts` and no other field than `role`, is a refusal: no part came.
    A field of the answer or of a candidate that is not in the types of the SDK, or a block reason beside a candidate, proves nothing either;
  - only final pictures came, and the candidates have at least their tokens (1,120 for one of `1K`), or only final texts, and the candidates are
    more than 0, or nothing came. A mixture, or a second candidate without parts, cannot be matched to the counts;
  - the bigint column can hold the sum. Counts and rates are multiplied as integers and rounded up, without floats;
  - **every known field has the type, or a value of the list, that the installed SDK names.** Absent and null are no objection for an optional
    field. `false`, `0` and `''` are there, so where they are not lawful they are wrong values and not absent ones. The table is below;
  - the `tokenCount` of a candidate, when it is present, is a safe non-negative integer, and the sum of all candidates is not above candidates +
    thoughts. Google does not say whether it holds the thoughts, so it may. A lower sum is no contradiction.

  | Known fields                                                                                                                       | Lawful when present                                                                                                                      |
  | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
  | answer, candidate, content, part, `inlineData`, `promptFeedback`, `usageMetadata`, an entry of a breakdown                         | an object                                                                                                                                |
  | `candidates`, `parts`, `safetyRatings`, each breakdown                                                                             | a list                                                                                                                                   |
  | `automaticFunctionCallingHistory`                                                                                                  | an empty list: more requests than one have more than one report                                                                          |
  | every count of the report, `tokenCount` of a candidate and of an entry                                                             | a safe non-negative integer                                                                                                              |
  | `finishReason`, `blockReason`, `modality`                                                                                          | a value of the list in the SDK, also `…_UNSPECIFIED`                                                                                     |
  | `serviceTier`, `trafficType`                                                                                                       | the values above                                                                                                                         |
  | `index`; `avgLogprobs`                                                                                                             | a number; also `"NaN"`, `"Infinity"` and `"-Infinity"`, as [JSON of protobuf](https://protobuf.dev/programming-guides/json/) writes them |
  | `role`, `thoughtSignature`, `finishMessage`, `continuationToken`, `createTime`, `modelVersion`, `responseId`, `blockReasonMessage` | a string, also an empty one                                                                                                              |
  | `text`, `data`, `mimeType`                                                                                                         | a string that is not empty; `mimeType` begins with `image/`                                                                              |
  | `thought`                                                                                                                          | `false`                                                                                                                                  |
  | `citationMetadata`, `groundingMetadata`, `logprobsResult`, `urlContextMetadata`, `sdkHttpResponse`, `modelStatus`                  | an object; the price does not read what is in it                                                                                         |

  Null is not taken for absent in a count, a breakdown or the `tokenCount` of an entry, and an entry must have its `tokenCount`. The matrix in
  `src/lib/image-ai-call.test.ts` holds every field against every form of a value, and is complete by the types.

  A field that we do not know, in the report or in an entry of a breakdown, is **no** objection: the SDK passes the report through, so a new
  field of Google would else make every picture cost its full reservation. It writes `image_usage_unknown_field` to the log, once for a call.
  Such a field in the answer, a candidate, a content, a part, `inlineData` or `promptFeedback` may be content, so it makes the call `unknown`,
  without this code: the code is about the report. Inside the objects that the price does not read, such as `groundingMetadata`, nothing is looked at.

  Then every part is charged at its own rate, also above the reservation: the candidates at the rate of text when only texts came, else at the
  rate of pictures. Anything else is `unknown`; nothing is estimated from a part of a
  report. The rule is the same for all Google picture models, for an error after the answer and for a late answer. Texts keep their own rule.

  An ordinary answer with one picture of `1K`: prompt 80, candidates 1,303, thoughts 433, total 1,816. This example
  ([google-picture-usage.json](../src/test/google-picture-usage.json)) is **built by us from the documentation, not a recorded answer**. A real
  `usageMetadata` of a picture of `gemini-nano-banana-2.1`, published by Google or recorded here, is UNKNOWN: the first live picture will show it.
  We ask for `responseModalities: ['IMAGE']` and not for `includeThoughts`, which decides
  [whether thoughts are returned or remain hidden](https://ai.google.dev/gemini-api/docs/generate-content/image-generation#thinking-levels) (read on
  2026-12-26), so an ordinary answer has only a picture. With a draft in the answer AI Studio is
  [reported](https://github.com/BerriAI/litellm/pull/52702) to count one picture too few.

- **A dead function.** After its two minutes the next taking first records the dead call in full (`image_call_expired`), in a
  transaction of its own, and then takes the place.
- **A late answer** is recorded by its own `callId`. It first ends its call as `unknown`, if that could not be written at the timeout, and only
  then a higher proven cost adds the difference: a late 4xx, 5xx or lower cost changes nothing. It gives out no picture, gives no attempt
  back and does not touch the place of another call.
- **A lost answer of the database.** The step is repeated once and sees in the row whether the first try was committed. When the taking is
  in doubt, nothing is sent and the call is cancelled. When a cost cannot be written twice, the picture is not given out, and the place expires:
  the full reservation is recorded then. After a timeout the late answer is still awaited and does the same earlier. There are no more tries than
  these two for each step, so a proven cost above the reservation can miss the account; `image_call_above_reservation` is logged once before
  the recording and does not need the database.
- **A personal picture** (`options.personal`) has besides a share of the month and a number of attempts per UTC month, both read on the
  server: `PERSONAL_EMOJI_MONTHLY_BUDGET_USD` (6 when not set) and `PERSONAL_EMOJI_ATTEMPTS_PER_MONTH` (10 when not set). The number of attempts
  is a plain integer up to 9007199254740991, the largest that is held exactly. A malformed value refuses
  every personal picture, 0 switches them off. The picture is stored as the one draft of the person for 24 hours, in the transaction that
  records its cost. An id that is known already gets `409` `ai_call_known` and pays nothing;
  the route answers with the outcome of that press instead ([api.md](api.md#post-apipersonal-emoji)). It is behind `PERSONAL_EMOJI_ENABLED`.
- **Before `open`** (`acceptFrom` is empty) every picture call is answered «busy»: [ops.md](ops.md#opening-and-closing-of-picture-calls-age-2098).

### Busy and used up

| Answer                                                         | When                                                                                                                             | What helps                                      |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `503`, `ai_busy`, `Retry-After: 30`                            | another picture call runs; pictures are not accepted yet; only open reservations of other AI calls stand in the way of the month | trying again a little later                     |
| `503`, `ai_month_used_up`                                      | the recorded spending of the month and this reservation pass the cap                                                             | the new UTC month; the text names its first day |
| `503`, `personal_share_used_up` or `personal_attempts_used_up` | the same for the share of personal pictures, or the attempts of the person                                                       | the new UTC month                               |
| `503` without a code                                           | the account cannot be read, or paid AI is not allowed in this database                                                           | nothing that the person can do                  |

Used up is said also while the place is taken. Reservations in a month that did not change for two minutes were left by dead processes and
count as spent. The rule for the month is common to texts and pictures. A busy answer uses nothing: no unit, no money, no attempt, and
not the one «Generate» of a pending product, own or of a family.

## Monthly monetary cap and input limits

In addition to the per-user daily call counters, all paid HTTP AI routes and the
`scripts/db-products.ts import` CLI share a persistent UTC-month monetary cap stored in PostgreSQL
(`ai_monthly_budgets`, `src/lib/ai-budget.ts`):

- **Configured cap (`AI_MONTHLY_BUDGET_USD`)**: unset, empty, or whitespace defaults to `$10.00`
  (`10_000_000` micro-USD). `"0"` disables paid AI under the monthly cap (`503`). Any malformed
  or negative value fails closed (`503`, logging `INVALID_MONTHLY_BUDGET` and the env name without
  the raw value).
- **Atomic pre-call reservation & reconciliation**: before contacting a provider, `runTextAiCall` /
  `runMonthlyBudgetedTextAiCall` (`src/lib/text-ai-call.ts`) and `runImageAiCall`
  (`src/lib/image-ai-call.ts`) validate that the active configuration has a known cost reservation
  (`src/lib/ai-pricing.ts`, tied to verified Google models, UTF-8 byte input bounds of the
  sent request, `candidateCount: 1` and `maxOutputTokens = 4096` combined cap on `candidates + thoughts`
  for up to 3 text attempts including `GOOGLE_TEXT_MODEL_FALLBACK`, and `candidateCount: 1` with
  the model-specific output reservation described above via
  `models.generateContent`). Unproven/retired Google image models and OpenAI `gpt-image` configurations fail
  closed before DB reservation or SDK construction (`EmojiImageGenerationError('configuration')` for
  invalid/unproven Google models; `AiCostUnboundedError` / HTTP `503` `api.aiQuota.unavailable` on
  OpenAI image generation, while preserving bounded Google text functionality including Stage 1 of
  `smart-create`). Execution adapters verify sent prompt bounds and model configuration match the
  active reservation before calling any SDK.
  After the provider settles, the reservation is reconciled against actual reported usage
  (`usageMetadata` for Gemini `generateContent`) or conservative upper-bound component allocation
  compatible with known counters (never subtracting an unmeasured input upper-bound estimate from
  `totalTokenCount`: when `totalTokenCount` is present, unattributed tokens above measured minimums
  are allocated from highest-rate to lowest-rate missing components, and when `totalTokenCount` is
  absent, missing `candidates`/`thoughts` use the remaining `maxOutputTokens` ceiling and missing
  `prompt` uses UTF-8 byte upper bounds); pre-SDK failures and explicit
  rejections (`400`/`401`/`403`/`404`/`422`/`429`/`RESOURCE_EXHAUSTED`) record `$0`, while
  ambiguous upstream failures (`408`/`500`/`502`/`503`/`504`/`UNAVAILABLE`/`TIMEOUT`) are treated as
  potentially billed.
  The last two sentences are about texts; for pictures the table of [the one door](#the-one-door-of-picture-calls) holds.
- **The mark of the writer.** `reserveMonthlyAiBudget` sets `clickmoji.ai_writer` for its transaction, in the statement that raises the
  reservation. Pictures, texts and the CLI all use this function. After `open` the database refuses a rise without the mark, so an
  earlier version of the site cannot pay.
- **Fail-closed accounting**: if `ai_monthly_budgets` cannot be read or updated at reservation time,
  the request fails closed with HTTP `503` and a localized AI-only unavailability message; non-AI
  routes remain unaffected. For a text, reconciliation requires a matching row with `"reservedMicroUsd" >=
ceilingMicroUsd` (no `GREATEST` clamping), records full `actualMicroUsd` on overspend, and
  propagates `MonthlyBudgetAccountingError` on zero matched rows, DB failure, or actual spend
  exceeding the reserved ceiling (`overspend_above_ceiling`).
- **Server-side input bounds before providers**:
  - `POST /api/lists/import-text`: body <= 16 KiB (`413`, invalid JSON `400`), `text` <= 2000 chars
    (`400`), `listId` validated against `^[a-zA-Z0-9_-]{1,64}$` (`400`), and assembled prompt cap
    (`413`) in `src/lib/services/ai-products.ts`.
  - `POST /api/products/smart-create`: body <= 8 KiB (`413`), `productName` <= 120 chars (`400`),
    optional `categoryId` validated against `^[a-zA-Z0-9_-]{1,64}$` (`400`).
  - `POST /api/products/bulk-import`: body <= 32 KiB (`413`), `productNames` <= 50 items, each
    <= 120 chars, <= 2000 chars total (`400`).
  - `POST /api/emoji/generate`: body <= 16 KiB (`413`), `productName` <= 120 chars (`400`),
    optional `description` <= 500 chars (`400`).

## Cache strategy

Emoji generation exposes a deterministic cache key:

```ts
getEmojiGenerationCacheKey(productName, description);
```

The key includes the prompt version actually used — `emoji-image-v2` on the Google branch,
`emoji-image-v2-transparent` on the OpenAI one — plus the normalized product name and the normalized
description. The project does not persist generated image cache entries yet, but responses include
`cacheKey` and `promptVersion` so a durable cache can be added without changing route contracts.
