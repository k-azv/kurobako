# Separate Local Derivation Provenance from AI Generation Asset Metadata

Kurobako stores provenance for non-recipe media derivations—including deterministic local operations (`image_crop` and upcoming local editing/FFmpeg operations such as image annotation, frame extraction, video trimming, muxing, overlays, and audio effects) as well as mask-based AI post-processing edits whose ephemeral guide/mask inputs cannot replay as a standard **Node Config** (see [ADR 0020](0020-client-masked-image-inpaint-via-derivation-provenance.md))—in dedicated `asset_derivations` and `asset_derivation_inputs` tables rather than reusing `asset_metadata`. Keeping `asset_metadata` strictly scoped to replayable AI node generation recipes preserves `HasMetadata` semantics across all existing consumers (prompt saving, version config restoration, and batch-export AI-generated badges) without scattering source-kind guards, while still integrating `asset_derivation_inputs` into single-hop Tier 2 soft-deletion protection ([ADR 0005](0005-separate-blobs-from-logical-assets-and-two-tier-deletion.md)) and project duplication.

## Considered Options

- **Add a `source_kind` discriminator column to `asset_metadata` (`"generation"` vs. `"derivation"`)**: Rejected because `asset_metadata` enforces AI-specific schema and invariants (`model_id`, `input_mode`, archived prompt tokens, and provider parameter maps), and `HasMetadata` is already consumed across backend and frontend surfaces to gate "Save Prompt", version config restoration, and AI-generated output filtering; overloading it risks leaking AI actions onto cropped or edited media whenever a consumer omits a discriminator check.
- **Store derivation inputs with bare foreign keys (`ON DELETE SET NULL`) outside Tier 2 deletion checks**: Rejected because [ADR 0005](0005-separate-blobs-from-logical-assets-and-two-tier-deletion.md) establishes consistent single-hop provenance visibility when deleting project assets; routing `asset_derivation_inputs` through the same Tier 2 soft-block flow lets creators see which derived assets came from an original asset before explicitly detaching and deleting it, without ever pinning disk blobs invisibly.
- **Record only a single `source_asset_id` column on `asset_derivations`**: Rejected because upcoming local media operations in the same roadmap (video audio muxing and image watermarking) take multiple direct source assets; a paired `asset_derivation_inputs` table mirrors `asset_metadata_inputs` cleanly with minimal schema overhead and avoids rewriting the table later.

## Consequences

- `HasMetadata` remains `true` exclusively for AI-generated assets backed by `asset_metadata`; derived local assets expose `HasDerivation = true` and `HasMetadata = false`, ensuring "Save Prompt", version config application, and AI-generated badges never activate on cropped or locally edited media.
- `UsageChecker` includes live (`removed = 0`) rows in `asset_derivation_inputs` as Tier 2 detachable usages alongside `asset_metadata_inputs`, and confirmed Tier 2 deletion detaches both tables atomically while preserving the recorded input filename, kind, and role for viewer display.
- Project cloning duplicates `asset_derivations` and `asset_derivation_inputs` with remapped project asset IDs alongside `asset_metadata`.
- `MediaViewer` inspects derivation provenance independently of AI generation metadata and presents concise read-only source/operation details (e.g., operation type, crop parameters or read-only inpaint prompt/model facts per [ADR 0020](0020-client-masked-image-inpaint-via-derivation-provenance.md), and source asset preview or removed placeholder) without **Save Prompt** or **Apply Config** controls.
- Per project policy (pre-release zero backward compatibility), `asset_derivations` and `asset_derivation_inputs` are added directly to the `internal/asset` schema definition without incremental migration shims.

## References

- Single-hop provenance and two-tier deletion rules are defined in [ADR 0005](0005-separate-blobs-from-logical-assets-and-two-tier-deletion.md)
- Version config restoration from AI `Asset Metadata` is defined in [ADR 0006](0006-derive-version-config-restoration-from-asset-metadata.md)
- Non-recipe client-masked image inpainting derivation provenance and lossless PNG persistence are defined in [ADR 0020](0020-client-masked-image-inpaint-via-derivation-provenance.md)
