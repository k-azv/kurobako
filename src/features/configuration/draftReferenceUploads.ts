import type { Asset, NodeDraft } from "@/mygo";
import { cloneDraft } from "./draftHelpers";
import { enqueueOperation, isEpochStale, waitForBackgroundBarriers } from "./draftControllerQueue";
import type { DraftSession } from "./nodeDraftController";

export function beginUpload(state: DraftSession, kind: string): string {
  // 令牌登记时捕获 queueEpoch；reset/discard/冲突只退役预留并保留该纪元，
  // 仍在传输的旧上传进入 authorize/commit 时据此判定过期并清理孤立素材
  const token = state.uploads.begin(kind, state.queueEpoch);
  state.notify();
  return token;
}

export function cancelUpload(state: DraftSession, token: string): void {
  // 已退役的令牌不再占用配额，移除时无需触发界面通知
  if (state.uploads.cancel(token)) state.notify();
}

export function reservedKinds(state: DraftSession, excludeToken?: string): Record<string, number> {
  return state.uploads.reservedKinds(excludeToken);
}

// 上传前准入在串行队列内复检；成功仅结束预检，token 预留由后续导入与 commitUploadedAsset 继续持有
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
            throw new Error(result.reason || "没有可用的参考角色");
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

// 完成上传：plan 等待期间持续占用 token 预留以防并发超额；
// 任何失败或纪元过期分支都必须释放预留并清理已落库资产，正常提交则在无 await 的同步段解除预留并转交 pendingAssets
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
          // 以下检查、读取最新草稿、清理预留、登记待确认素材与写入待保存草稿全程同步无 await，
          // 保证过期重置不能在预留已解除但素材尚未纳入草稿的间隙插入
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
