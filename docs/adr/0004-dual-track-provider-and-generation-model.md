---
status: accepted
---

# Dual-Track Provider and Generation Model Architecture

Kurobako integrates all four node kinds (`text`, `image`, `video`, `audio`, where `audio` covers both TTS and music models) through two distinct capability tracks because media generation APIs lack a cross-vendor standard while text LLMs have converged onto four enumerable protocols. Media generation (`image`, `video`, `audio`) supports official vendor presets only, declared in `generation` via static preset definitions (sites, supported text protocols, and fixed built-in model capability matrices by node kind, while `Provider` stores uniform authentication credentials and optional custom `Base URL` overrides in advanced settings) paired with registered `Driver` interface implementations matched deterministically by `(preset_id, model_id)` and reusing model-family logic via shared package helpers and Go struct embedding (`syncMediaOnlyDriver`). Text generation (`text` LLM) supports four standard text protocols (`OpenAI Chat Completions`, `OpenAI Responses`, `Anthropic Messages`, `Google Gemini`) across both official presets and custom providers, including remote `/models` discovery merged non-destructively with manually entered model IDs; official media-track `Provider` instances also expose the preset's built-in text models to `text` nodes over `openai_chat`.

## Considered Options

- **Third-party relays and external JSON capability DSL for media**: Rejected because media APIs vary widely in async task lifecycles, file pre-upload, and output retrieval; supporting unverified relay mappings adds maintenance and runtime ambiguity without a universal media protocol.
- **Single-file or project-SQLite credential storage**: Rejected because embedding secrets in project databases risks credential leakage across project shares and metadata; `Provider` entries and credentials live in `providers.json` (`0600`) in the application user data directory, while node drafts, in-flight generation task frozen inputs (held only while a task is active and released upon completion, failure, or cancellation), and archived output `Asset Metadata` (the sole source of truth for historical generation configurations) record only immutable `provider_id` and `model_id`.

## Consequences

- Every configured service connection is a `Provider` with an immutable `provider_id` primary key and a unique non-duplicate display `Name`, allowing multiple `Provider` instances per vendor preset.
- Within `generation`, responsibilities split explicitly across three seams rather than one monolithic driver interface:
  - **Capability catalog and graded validation (`generation.Service`)**: `ListModels` (local per-node-kind catalog across configured `Provider` instances), `ResolveProviderModel`, and `ValidateDraft` (drafts remain saveable; `error` blocks submission while `warning` informs) resolve capabilities from static presets and merged manual/discovered text model lists, exposing input modes, mode-scoped parameter overrides, cross-parameter constraints, role min/max/mutual-exclusion rules, machine `Value` plus display `Label`, and `SupportsCancel`.
  - **Connectivity, discovery, and dynamic options (`generation.Service`)**: `PingProvider` / `PingProviderInput` (site voice probe for media presets; protocol `/models` endpoints for text providers), `DiscoverProviderModels` (non-destructive merge of remote `/models` into `DiscoveredModels` while retaining `ManualModels`), and `ListOptions` (keyed by `paramKey`, initially for built-in and account-cloned MiniMax voices with local cache fallback) run as service-level HTTP operations outside `Driver`.
  - **Execution contract (`Driver`)**: covers task execution only—`Submit` (encapsulating local asset pre-upload or encoding), `GetTask`, `Download` (encapsulating `file_id` resolution, auth headers, and hex/base64 decoding), `Cancel`, and `StreamText` (editing text node bodies in place without versions or metadata)—selected by `(preset_id, model_id)` for media tasks and by effective protocol for text tasks.
- Go implementations follow flat, linear control flow and concrete types first; adding a new official media vendor or model generation requires a Go release, replacing Slice 1 placeholder catalog, draft, and configuration UI code without backward compatibility.
- The single-row configuration footer keeps the clickable node-type pill (showing only the locked type once locked), a width-adaptive model pill always displaying `<model> · <Provider>`, value-only dropdown pills, text toggle pills, searchable option popovers with refresh, and a `More` popover strictly for low-frequency parameter overflow. Cross-model or cross-provider switches retain prompts, reference slots, and canvas wires (remapping compatible media roles), inherit valid semantic parameters, and stash model- or provider-specific parameters (including `voice_id` isolated by `provider_id`) in `NodeDraft.param_stash`.

## References

- Domain terms are maintained in [GLOSSARY.md](../../GLOSSARY.md) and architectural boundaries in [architecture.md](../architecture.md)
- In-flight frozen inputs and metadata-based version draft restoration boundaries are recorded in [ADR 0006](0006-derive-version-draft-restoration-from-asset-metadata.md)
