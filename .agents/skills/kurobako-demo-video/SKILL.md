---
name: kurobako-demo-video
description: 仅当用户明确要求录制 Kurobako 应用界面复现或功能演示视频时使用
---

# Kurobako 演示录屏

主会话负责定义演示场景与验收交付，将实际录制与自验交给独立上下文的子代理闭环完成

## 步骤

1. 派生独立子代理执行录制（支持指定模型时优先选用 `gemini-4-hydrogen` / `high` 档），在任务说明中提供：
   - 要演示的场景清单与每步要展示的状态变化
   - 仓库外的产物输出目录（如会话临时/scratch 目录）
   - 执行手册路径：[references/recording.md](./references/recording.md)（底层封装见 [scripts/recorder.py](./scripts/recorder.py)）
2. 收到子代理返回的最终 `.mp4` 路径、各场景时间戳与自验摘要后直接转交用户（完成判据：成片已在子代理内通过 `probe_video` 与关键帧读图核验）
