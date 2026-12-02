import { translateLibraryError } from "@/lib/errorMessages";
export const taskLockedDeleteMessage = "节点存在未结束的生成任务，暂时无法删除";
export const taskLockedContentMessage = "节点存在未结束的生成任务，暂时无法修改内容";

export function errorMessage(error: unknown): string {
  return translateLibraryError(error, "媒体操作失败，请重试");
}
