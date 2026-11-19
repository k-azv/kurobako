---
status: accepted
---

# Separate Blobs from Logical Assets with Single-Hop Provenance and Two-Tier Deletion

Kurobako separates immutable physical media storage (`Blob`) from scope-owned logical asset records (`ProjectAsset` in `internal/asset`, `LibraryAssetItem` and `SavedPrompt` attachments in `internal/library`) so deleting project assets or entire projects never breaks saved library items and saved library items never block project cleanup. A `Blob` stores immutable media bytes and technical specifications (MIME type, byte size, dimensions, duration, FPS) without project ownership or `Asset Metadata`, and is deleted from disk immediately once all visible explicit holders (`ProjectAsset`, `Project Library` asset items, `Global Library` asset items, and reference-media attachments explicitly included in `SavedPrompt`) release it. Within a project, `Asset Metadata` records single-hop direct inputs only (no recursive ancestor chain), and deleting a `ProjectAsset` enforces two-tier protection: Tier 1 hard blocks active usage (current node content, current node draft slots, in-flight generation task frozen inputs, existing node generation version outputs, and edit timeline clips), while Tier 2 soft blocks when no Tier 1 usage remains and the asset is referenced only as a direct input in surviving project `Asset Metadata`, listing every affected output and allowing explicit user confirmation to detach those historical input references and physically remove the asset.

## Considered Options

- **Single `assets` table binding UI list items, library items, and physical files 1:1**: Rejected because it makes project cleanup and library independence mutually contradictory—either library entries block deleting project assets and deleting source projects, or deleting a project asset corrupts library items.
- **Merging container scope (`project_asset`, `project_library`, `global_library`) into `Asset Metadata` in one shared structure**: Rejected because container ownership and future library organization attributes (folders, tags, sorting) are collection concerns rather than intrinsic asset metadata; mixing them pollutes `Asset Metadata`, weakens project-scoped SQL indexing and cascade deletion safety, and risks leaking project-local generation provenance locks across scopes. Sharing `Blob` already eliminates media and technical-spec duplication cleanly.
- **Recursive chained provenance (`C.metadata -> Asset(B) -> Asset(A)`)**: Rejected because multi-step media workflows (4–8+ steps) live on the infinite canvas in-project, while transitive provenance locking or bundling creates unbounded hidden disk growth and opaque ancestor dependency chains for marginal off-canvas genealogy value.
- **Hidden reference-counted GC for historical inputs (Model A)**: Rejected because Kurobako is a local desktop video/audio tool where single intermediate videos easily reach tens or hundreds of megabytes; letting invisible metadata pointers pin `Blob` files on disk after the user removed them from Project Assets causes opaque ghost disk usage and eventually forces adding both a hidden-cache purifier and detached-metadata UI anyway.
- **Implicitly bundling upstream input media when saving a library asset item**: Rejected because library asset items and `SavedPrompt` serve orthogonal intents—saving an asset item shares the output itself, whereas saving a prompt shares input configuration (prompt, parameters, and explicitly selected reference images) without saving the output.

## Consequences

- Saving an output to a project or global library creates an independent `LibraryAssetItem` that holds the output's `Blob` directly without inheriting or holding references to upstream project inputs; saving both an output and its generation recipe requires saving the asset item and saving the prompt separately.
- `LibraryAssetItem` and `SavedPrompt` no longer act as `UsageChecker` blockers against deleting a `ProjectAsset`; deleting a `ProjectAsset` or its project leaves library items intact because `Blob` cleanup occurs only when every explicit holder is gone.
- `UsageChecker` classifies project-local usages into blocking (Tier 1) and detachable historical input references (Tier 2). Confirming Tier 2 deletion detaches the input slot in affected `Asset Metadata` records (preserving original filename, media kind, slot role, prompt, model, and parameters while marking the reference media removed) and deletes the `ProjectAsset` (and its `Blob` if no other explicit holder remains).
- Text node script bodies remain outside the Project Assets list and continue using copy-on-write separation when edited while referenced by in-flight generation tasks, `Asset Metadata`, or saved library script items; editing a text node updates wired downstream node drafts automatically via node references without mutating historical records or saved library scripts.

## References

- Domain terms are maintained in [GLOSSARY.md](../../GLOSSARY.md) and lifecycle rules in [architecture.md](../architecture.md#素材保留与删除)
- Related version draft restoration boundaries are recorded in [ADR 0006](0006-derive-version-draft-restoration-from-asset-metadata.md)
