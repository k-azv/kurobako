---
name: kurobako-e2e
description: 编写、扩展或排查 Kurobako Linux 无头桌面 E2E 测试套件时使用。提供分层边界判断、领域套件选址、scripts/e2e 共享基座用法与隔离验证流程
---

# Kurobako 桌面 E2E 编写与维护指南

本 skill 规范 Kurobako Linux 桌面端无头 E2E 的准入边界、共享基座复用与隔离验收流程，各套件职责与基础命令以 [scripts/README.md](../../../scripts/README.md) 为权威来源

## 1. 进入 E2E 前的分层判定

只有必须依赖真实桌面进程与宿主协议才能验证的行为才进入 E2E；其余逻辑优先下沉至 Go（`internal/*_test.go`）或前端 Bun（`tests/`）以保持毫秒级反馈：

- **必须进 E2E 的真实桌面契约**：真实 GTK / WebKitGTK 渲染与 DOM 几何、MyGo IPC 序列化、单实例锁与退出落盘屏障、PipeWire 真实音视频播放与 Wavesurfer 解码、Mutter `RemoteDesktop` 可信按键与虚拟指针输入及 `GSettings` `prefers-reduced-motion`、`main.go` 生产驱动注册、跨双进程重启恢复与物理文件清理
- **真实输入与合成事件选型**：涉及 WebKitGTK 原生右键菜单放行或抑制、真实命中测试与文本选区归属、`:hover` 与 `:focus-visible` 输入模态区分或外部指针收起弹层时，使用 `RemoteDesktopSession` 注入可信输入；常规业务菜单动作、禁用条件、焦点与 `Escape` 顺序及表单拖拽交互继续使用 `dom.py` 合成 DOM 事件，完整边界见 [真实虚拟指针与合成 DOM 事件的验证边界](../../../scripts/README.md#真实虚拟指针与合成-dom-事件的验证边界)
- **应下沉到 Go / Bun 的内容**：纯状态机迁移、草稿防抖与并发冲突组合、参考配额边界矩阵、菜单禁用态排列组合、目录校验与错误分支枚举

## 2. 套件选址与入口契约

- **优先扩展既有领域套件**：按业务能力归入 `scripts/e2e/suites/` 下对应的 8 个领域套件之一（职责对照见 [scripts/README.md](../../../scripts/README.md#业务能力域套件)），避免为单个 Ticket 或局部需求新建独立脚本
- **入口签名**：每个领域套件仅导出 `run(ctx: SuiteContext)`（`app_lifecycle.py` 另导出 `run_single_instance(ctx)` 供 `main_linux_test.go` 调用），由统一运行器 `scripts/run_e2e.py` 自动发现、复用单次 debug 构建并并行调度
- **结构门禁约束**（由 `scripts/check-test-hygiene.mjs` 自动拦截）：禁止新建 `e2e-ticket*.py` 命名文件、禁止在套件内使用 `importlib` 跨套件互载、单套件文件上限为 `1,200` 行

## 3. 共享基座与隔离约束

采用 `/usr/bin/python3` 零第三方依赖（仅标准库与系统 `dbus` / `gi`），统一复用 `scripts/e2e/` 共享模块：

- **`harness`**：隔离 D-Bus、SNI `StatusNotifierWatcher`、无头 `mutter`、PipeWire 虚拟音频、`AppSession`、`run_two_phase_suite`、短路径 `short_temp_dir`（校验 `sockaddr_un` 108 字节上限）与 `capture_scene`
- **`dom`**：经 `MYGO_AUTOMATION` 派发合成 DOM 事件的查询与交互原语，覆盖 ReactFlow 拖拽连线、Tiptap 编辑、右键菜单、文件拖放、原生文件对话框页面桩与 `mygo_call` 只读断言
- **`fake_provider`**：跨重启存活的并发安全 `FakeProviderServer`，统一提供 MiniMax V1/V2 媒体、模型与音色发现、4 类文本 SSE 流式响应与中断故障注入
- **`media_fixtures` / `remote_desktop` / `db`**：PNG/WAV/`ffmpeg` MP4 样本与导出比对、GSettings `keyfile` 与 Mutter `RemoteDesktop` 可信按键与虚拟指针注入及像素对比、只读 URI SQLite 查询与可控保存失败触发器
- **严格隔离与防反模式**：
  - 禁止使用 `--headed` 或触碰宿主桌面，禁止在套件内自建 `BaseHTTPRequestHandler` 或直接使用裸 `tempfile.TemporaryDirectory`
  - 业务状态变更通过真实界面控件、键盘或拖拽触发；`mygo_call` 与 `db.py` 只读 SQLite 仅用于状态断言与少数前置夹具/故障注入
  - 生成链路默认走生产驱动注册（只设置 `KUROBAKO_LOOPBACK_ONLY=1`，不设置 `KUROBAKO_E2E_DRIVER`）；仅构建纯前端版本或焦点交互场景时按需使用 `KUROBAKO_E2E_DRIVER=loopback`
  - 若需自行派生子进程，必须传入 `start_new_session=True` 并在 `try ... finally` 中调用 `stop_process` 回收进程组

## 4. 验证与同步完成条件

1. **语法校验**：`/usr/bin/python3 -m py_compile scripts/e2e/suites/<suite>.py`
2. **隔离实跑受影响套件**（必须加硬超时与输出截断；迭代期间可传入 `--app <prebuilt>` 复用构建好的 debug 二进制）：
   `timeout --kill-after=15s 240s /usr/bin/python3 scripts/run_e2e.py <domain> --jobs 1 2>&1 | tail -n 120`
3. **全仓门禁检查**：`timeout --kill-after=5s 60s bun run check`（确认 `check:tests` 与 `check:docs` 全部通过）
4. **文档与不变量同步**：若新增领域职责或 `KUROBAKO_SCENE_DIR` 截图输出，同步更新 [scripts/README.md](../../../scripts/README.md)；修改已有覆盖范围时对照核查核心不变量清单 [test-invariants.md](../../../docs/agents/test-invariants.md)
