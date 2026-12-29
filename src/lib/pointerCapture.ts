// 触发条件：合成 PointerEvent 或已被取消/释放的 pointerId；
// 移除后故障：setPointerCapture 抛出未捕获 NotFoundError 中断拖拽、平移或时间轴拖动启动；
// 守卫测试：tests/imageEditorModal.test.tsx、tests/videoEditorPlaybackTools.test.tsx
export function tryCapturePointer(element: Element, pointerId: number): void {
  if (typeof element.setPointerCapture !== "function") return;
  try {
    element.setPointerCapture(pointerId);
  } catch {
    // 合成事件或无效 pointerId 不阻断同节点指针事件回退
  }
}

// 触发条件：pointerup/cancel/lostpointercapture 重复触发或合成事件未捕获过该指针；
// 移除后故障：releasePointerCapture 抛出未捕获 NotFoundError 中断拖拽态复位；
// 守卫测试：tests/imageEditorModal.test.tsx、tests/videoEditorPlaybackTools.test.tsx
export function tryReleasePointer(element: Element, pointerId: number): void {
  if (typeof element.releasePointerCapture !== "function") return;
  try {
    if (typeof element.hasPointerCapture === "function" && !element.hasPointerCapture(pointerId)) {
      return;
    }
    element.releasePointerCapture(pointerId);
  } catch {
    // 仅在指针仍处于捕获态时释放
  }
}
