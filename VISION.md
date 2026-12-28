# Gezellig

## Vision

Developers can use their AI subscriptions from the editor or agent harness they choose. They connect once to a local gateway and choose which account and model does the work.

## Problem

Each subscription has its own client, model names, sign-in method and limits. Switching editors can hide an allowance the developer already pays for. An API key can draw from a different budget on the same account.

## Principles

- Make the provider and model visible. Respect an explicit selection. Let the user decide when another provider can receive a request.
- Distinguish an included allowance from API usage. Show uncertainty when a provider cannot confirm coverage or remaining usage.
- Keep the gateway on loopback. Keep provider credentials out of editor configuration and responses.
- Keep the Node.js package small. Use the author's packages, Fastify and official provider tools and SDKs. Keep providers built in.
- Work must serve an established responsibility and respect explicit exclusions. Do only what the current task requests. Resolve a new responsibility or a conflict with the user before proceeding.

## Scope

### In scope

- Manage active providers and their settings from one CLI. Use existing sign-ins and protect stored keys.
- Show available models as `<provider>/<model-id>`. Explain account readiness, usage limits and how to connect a client.
- Route work from compatible clients, including OpenAI Chat Completions, Responses and Anthropic Messages. Preserve streaming, cancellation, tool calls and results where supported.
- Help users consume available allowances in the order they choose and recover when a provider reaches its limit.

### Out of scope

- The provider owns account access, billing, quotas and resets.
- The editor or harness owns its workspace, tool execution and user approvals. Gezellig does not replace the editor or require a desktop app.

## Success criteria

- A developer can enable a provider, check it, choose a listed model and get a reply without changing the gateway URL.
- Two different harnesses can use the same subscription without copying its credentials.
- A disabled or exhausted provider does not prevent work on another active provider. A failed request never silently switches to API billing.
- The user can see what handled a request and what to do when a connection fails.
