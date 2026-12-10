// 底部反馈堆叠与画布工具控制栏共用同一避让基线；生成面板可用的最大高度从此基线向上计算
export const canvasFeedbackBottom = 72;
const canvasFeedbackGap = 12;

export function computeCanvasBottomHudInset(feedbackHeight: number): number {
  if (feedbackHeight <= 0) return canvasFeedbackBottom;
  return Math.max(canvasFeedbackBottom, canvasFeedbackBottom + feedbackHeight + canvasFeedbackGap);
}
