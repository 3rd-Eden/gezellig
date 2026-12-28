# Local Platform integration

Start a real llama.cpp Responses-compatible server on `127.0.0.1` with a tool-capable model exposed as `gpt-6.3-astra`. Configure two disposable API keys accepted by that server and put them on separate lines in a temporary file. The check sends prompts only to that loopback server and makes no OpenAI requests.

```sh
GEZELLIG_LOCAL_URL=http://127.0.0.1:PORT \
GEZELLIG_LOCAL_KEYS=/path/to/disposable-keys \
node --test checks/platform-local.mjs
```

The check uses temporary CLI storage, the public package entry point, real HTTP, token counting, generation, overlapping gateway instances, cancellation, key replacement and wrong-key refusal. It deletes its temporary profile. It is not part of default test discovery. A server must implement the Responses input-token-count endpoint and support the `required` tool choice. No actual Platform billing is verified.

## Provider payment refusal

The separate billing check requires two HTTP services bound to `127.0.0.1` and one disposable key accepted by both. Supply a local billing gateway whose test allowance is exhausted. For that key, it must list `gpt-6.3-astra` at `GET /v1/models` and return HTTP 402 at both `POST /v1/responses/input_tokens` and `POST /v1/responses`. The independent count service must accept the same model and return a successful input-token count. Simple AI Gateway 0.1.0 backed by llama.cpp and a separate llama.cpp counter were used for this check.

```sh
GEZELLIG_BILLING_URL=http://127.0.0.1:BILLING_PORT \
GEZELLIG_COUNT_URL=http://127.0.0.1:COUNT_PORT \
GEZELLIG_BILLING_KEY_FILE=/path/to/one-disposable-key \
node --test checks/platform-rejection.mjs
```

Each case starts with a fresh CLI profile, a one-dollar local estimate and saved fallback. One sends every SDK request to the billing gateway. The other sends only the count request to the counter, allowing generation to reach the billing gateway. Both check the upstream HTTP statuses, the client error and the saved grant after restarting Gezellig. This exercises a local payment refusal. Live OpenAI grant eligibility and billing require separate verification.
