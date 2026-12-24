# 录屏子代理执行手册

隔离桌面与输入基座以 [scripts/README.md](../../../../scripts/README.md#agent-桌面验收隔离规则) 为权威，本手册只补充演示录屏的专属步骤

## 1. 准备与连续录制

1. 在临时或 scratch 目录准备产物路径（`raw.mp4`、`captions.srt`、`final.mp4`），按需编译或复用当前工作树二进制
2. 组合 `scripts/e2e/harness.py` 的 `short_temp_dir`（转为 `Path`）+ `isolated_desktop(tmp_path, env, content_size="1280x860", monitor_size="1280x860")` 启动隔离桌面，经 `scripts/e2e/providers.py` 与 `FakeProviderServer` 创建供应商，并按需使用 `scripts/e2e/db.py` 预置稳定夹具
3. 导入 [scripts/recorder.py](../scripts/recorder.py) 的 `DemoRecorder` 开启实时连续录屏（内置真实光标嵌入与恒定 30fps 封装），配合 `scripts/e2e/remote_desktop.py` 的 `RemoteDesktopSession` 驱动真实光标移动与键鼠交互：
   ```python
   with DemoRecorder(env, raw_mp4) as rec:
       with rec.caption("场景一：点击切换至 V1 并应用配置"):
           # 平滑移动指针、短暂停顿、执行操作并展示结果
           ...
   rec.write_srt(srt_path)
   burn_subtitles(raw_mp4, srt_path, final_mp4, margin_v=24)
   ```

## 2. 观看节奏与字幕布局

- **舒适停顿节奏**：光标到位后停顿 `0.4–0.6s` 再点击，关键悬停与界面变化保留 `1.5–2.5s`，场景过渡保留 `1.0–1.5s` 呼吸时间
- **字幕自包含可读**：每条字幕保持 1–2 行直白中文，面向未读过内部文档或上轮报告的审查人，说清「正在做什么操作 + 画面应看到什么结果」（例如「原图被删后粘贴与重做：只跳过缺失图片，不重复算素材」）；严禁在字幕中出现 `R1/R2/R3`、`修复项1/2`、`Round 1/2`、`US-14`、`Ticket 02` 等内部编号、复验轮次代号、代码标识符或内部字段名
- **底部字幕避让**：若演示重点在画布正下方（如底部回执胶囊或轻提示），调高 `burn_subtitles(..., margin_v=84)` 使字幕位于胶囊上方，确保两者清晰可读

## 3. 交付自验判据

每项核验通过后，向主会话返回 `final.mp4` 绝对路径、各场景时间戳与自验摘要：

1. 调用 `probe_video(final_mp4)` 确认 `width=1280`、`height=860`、`avg_frame_rate="30/1"`、时长与场景节奏匹配且帧数完整
2. 调用 `extract_keyframes(final_mp4, [...], check_dir)` 在各场景关键节点抽帧并逐张读图，确认画面连贯、光标对齐目标、中文底部字幕清晰自包含（无内部编号或实现代号）且与关键 UI 互不遮挡
