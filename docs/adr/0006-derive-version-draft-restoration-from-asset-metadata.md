---
status: accepted
---

# Derive Version Draft Restoration from Asset Metadata Without Historical Wire Reattachment

Kurobako removes persisted per-version submission snapshots and automatic historical canvas wire reattachment: once a generation task succeeds and archives its output, the output's `Asset Metadata` is the single source of truth for its generation recipe (prompt, model, parameters, and single-hop direct inputs), while a `Generation Version` records only its owning node, output `asset_id`, and timestamp. Switching a node's `Selected Version` (updating `Node Content`) is decoupled from applying that version's configuration to the current `Node Draft` (which the user may optionally choose during version switching or invoke separately). When applying a version's configuration to the current draft, existing incoming canvas wires (`Node Reference` inputs) are kept intact rather than broken or rewritten; direct inputs read from the output's `Asset Metadata` are merged as `Independent Asset` slots after deduplicating against currently wired source node assets by `asset_id`/`blob_id`, missing deleted inputs are skipped with a non-blocking notice, and any resulting model slot-quota overflow or media incompatibility is surfaced by the draft's tiered validation (allowing draft save while blocking submission).

## Considered Options

- **Persisting a per-version submission snapshot (`version -> slot -> source_node_id`) to conditionally restore historical wires**: Rejected because it duplicates input references alongside `Asset Metadata`, introduces cross-layer topology state (`node -> slot -> node`) outside `Asset Metadata`, and creates unpredictable UX where selecting an older version silently detaches current wires or conditionally reattaches old wires depending on whether an upstream node happened to change content.
- **Coupling version selection to unconditional draft replacement and breaking current incoming wires**: Rejected because users frequently switch between generated versions (`V1`/`V2`/`V3`) to feed a preferred output downstream without wanting to destroy their in-progress draft or tear down an already wired canvas pipeline.

## Consequences

- Frozen submission inputs exist only for in-flight (non-terminal) generation tasks (Tier 1 hard block) and are released upon reaching any terminal state (completion, failure, cancellation, or abandonment); completed versions add zero duplicate input references, reducing Tier 2 soft-block input references to surviving `ProjectAsset` `Asset Metadata` alone.
- Applying a version's configuration never mutates canvas edge topology; users keep their active node-referenced pipeline while bringing in the historical prompt, parameters, and non-duplicate independent reference assets.
- If a direct input in `Asset Metadata` was removed via Tier 2 deletion (see [ADR 0005](0005-separate-blobs-from-logical-assets-and-two-tier-deletion.md)), applying that version skips only the removed slot with a clear notice while restoring the output, prompt, parameters, and remaining live inputs.

## References

- Domain terms are maintained in [GLOSSARY.md](../../GLOSSARY.md) and version behavior in [architecture.md](../architecture.md#版本提交与-metadata)
- Related storage and deletion boundaries are recorded in [ADR 0005](0005-separate-blobs-from-logical-assets-and-two-tier-deletion.md) and [ADR 0001](0001-separate-node-drafts-from-generated-assets.md)
