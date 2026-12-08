import type { Asset, NodeDraft } from "@/mygo";
import { cloneDraft } from "./draftHelpers";
import { enqueueOperation, isEpochStale, waitForBackgroundBarriers } from "./draftControllerQueue";
import type { DraftSession } from "./nodeDraftController";

export class ReferenceAdmissionRejectionError extends Error {}

export function beginUpload(state: DraftSession, kind: string): string {
  const token = state.uploads.begin(kind, state.queueEpoch);
  state.notify();
  return token;
}

export function cancelUpload(state: DraftSession, token: string): void {
  if (state.uploads.cancel(token)) state.notify();
}

export function reservedKinds(state: DraftSession, excludeToken?: string): Record<string, number> {
  return state.uploads.reservedKinds(excludeToken);
}

export function authorizeUpload(
  state: DraftSession,
  token: string,
  assess: (
    base: NodeDraft,
    reservedKinds: Record<string, number>,
  ) => Promise<{ allowed: boolean; reason?: string }>,
): Promise<void> {
  if (state.disposed) {
    releaseInFlightUpload(state, token);
    return Promise.reject(staleDraftError(state));
  }
  const uploadEpoch = state.uploads.epochOf(token);
  return enqueueOperation(
    state,
    async (epoch) => {
      try {
        while (true) {
          const { base, seqBefore } = await awaitStableUploadBase(state, epoch, uploadEpoch);
          const result = await assess(base, state.uploads.reservedKinds(token));
          await waitForBackgroundBarriers(state);
          if (!verifyUploadCommitReady(state, epoch, uploadEpoch, seqBefore)) continue;
          if (!result.allowed) {
            throw new ReferenceAdmissionRejectionError(result.reason || "没有可用的参考角色");
          }
          return;
        }
      } catch (cause) {
        releaseInFlightUpload(state, token);
        state.notify();
        throw cause;
      }
    },
    { trackPlanning: true },
  );
}

export async function commitUploadedAsset(
  state: DraftSession,
  token: string,
  asset: Asset,
  plan: (base: NodeDraft, reservedKinds: Record<string, number>) => NodeDraft | Promise<NodeDraft>,
): Promise<void> {
  const uploadEpoch = state.uploads.epochOf(token);
  await enqueueOperation(
    state,
    async (epoch) => {
      try {
        while (true) {
          const { base, seqBefore } = await awaitStableUploadBase(state, epoch, uploadEpoch);
          const planned = await plan(base, state.uploads.reservedKinds(token));
          await waitForBackgroundBarriers(state);
          // verifyUploadCommitReady 到 editDraft 之间必须同步无 await，防止预留解除后、素材入草稿前被 reset 插队
          const latest = verifyUploadCommitReady(state, epoch, uploadEpoch, seqBefore);
          if (!latest) continue;
          const committedDraft = {
            ...cloneDraft(planned),
            revision: latest.revision,
            expected_revision: latest.expected_revision,
            prompt: latest.prompt,
          };
          releaseInFlightUpload(state, token);
          state.uploads.trackPending(asset.id);
          state.editDraft(committedDraft, true);
          return;
        }
      } catch (cause) {
        releaseInFlightUpload(state, token);
        await state.dependencies.deleteAsset(asset.id).catch(() => {});
        state.notify();
        if (isUploadStale(state, epoch, uploadEpoch)) throw staleDraftError(state);
        throw cause;
      }
    },
    { trackPlanning: true, trackEdit: true },
  );
}

async function awaitStableUploadBase(
  state: DraftSession,
  epoch: number,
  uploadEpoch: number | undefined,
): Promise<{ base: NodeDraft; seqBefore: number }> {
  await waitForBackgroundBarriers(state);
  if (isUploadStale(state, epoch, uploadEpoch)) throw staleDraftError(state);
  if (!state.dependencies.isLive()) throw new Error("节点已删除");
  const base = state.effectiveDraft();
  if (!base) throw new Error("节点草稿尚未加载");
  return { base: cloneDraft(base), seqBefore: state.serverApplySeq };
}

function verifyUploadCommitReady(
  state: DraftSession,
  epoch: number,
  uploadEpoch: number | undefined,
  seqBefore: number,
): NodeDraft | undefined {
  if (isUploadStale(state, epoch, uploadEpoch)) throw staleDraftError(state);
  if (!state.dependencies.isLive()) throw new Error("节点已删除");
  if (state.serverApplySeq !== seqBefore) return undefined;
  const latest = state.effectiveDraft();
  if (!latest) throw new Error("节点草稿尚未加载");
  return latest;
}

function isUploadStale(state: DraftSession, queueEpoch: number, uploadEpoch?: number): boolean {
  return (
    isEpochStale(state, queueEpoch) ||
    (uploadEpoch !== undefined && isEpochStale(state, uploadEpoch))
  );
}

function releaseInFlightUpload(state: DraftSession, token: string): void {
  state.uploads.completeInFlight(token);
}

function staleDraftError(state: DraftSession): Error {
  return new Error(state.disposed ? "节点草稿已释放" : "节点草稿已重置");
}
