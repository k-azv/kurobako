---
name: kurobako-e2e
description: 编写、扩展或排查 Kurobako Linux 无头桌面 E2E 测试套件时使用。提供分层边界判断、领域套件选址、scripts/e2e 共享基座用法与隔离验证流程
---

# Kurobako 桌面 E2E 编写与维护指南

领域套件、共享基座、隔离规则与输入边界以 [scripts/README.md](../../../scripts/README.md) 为权威

## 1. 分层判定（E2E vs Go/Bun）

- **进 E2E**：仅限依赖真实桌面进程与宿主协议的行为（桌面 WebView 渲染与几何、MyGo IPC 序列化、单实例锁与退出屏障、PipeWire 音视频播放、Mutter `RemoteDesktop`、`cmd/kurobako/main.go` 生产驱动注册、双进程重启恢复与物理文件清理）
- **下沉 Go/Bun**：纯状态机、防抖/并发冲突、配额/校验矩阵、菜单禁用态组合、错误分支枚举
- 虚拟指针与合成 DOM 事件边界见 [scripts/README.md](../../../scripts/README.md#真实虚拟指针与合成-dom-事件的验证边界)

## 2. 套件入口与运行选型

- 按业务能力扩展 `scripts/e2e/suites/` 下对应套件（见 [业务能力域套件](../../../scripts/README.md#业务能力域套件)），复用 [共享 E2E 基座](../../../scripts/README.md#共享-e2e-基座)（`/usr/bin/python3` 零第三方依赖）
- 每套件导出 `REQUIRED_CAPABILITIES`（目前 6 个跨平台套件为空元组 `()`，见 [业务能力域套件](../../../scripts/README.md#业务能力域套件)）与 `run(ctx: SuiteContext)`（`app_lifecycle.py` 另导出 `run_single_instance(ctx)`），由 `scripts/run_e2e.py` 自动发现调度并按平台能力执行或显式汇报 `SKIPPED`（Linux 默认开启 `--strict-skips` 防遗漏）
- **供应商夹具**：全部套件走 `cmd/kurobako/main.go` 生产启动装配，经 [providers.py](../../../scripts/e2e/providers.py) 与 `FakeProviderServer` 以公开绑定创建供应商；不得依赖专用回环驱动环境变量
- **交互与回收**：状态变更经真实 UI/键盘/拖拽触发，`mygo_call` 与 `db.py` 仅作只读断言或少量夹具/故障注入；自派生子进程必传 `start_new_session=True` 并在 `try ... finally` 用 `stop_process` 回收
- **构建配置与实拍复用**：应用构建配置位于 `mygo.config.ts`；临时界面实拍或探针直接复用 `scripts/e2e/harness.py` 的 `isolated_desktop` 与 `capture_window`（`isolated_display` 固定设置 `WEBKIT_DISABLE_DMABUF_RENDERER=1`，软件光栅化会跳过 `backdrop-filter: blur()`，截图中半透明毛玻璃层呈无模糊状态属测试环境渲染特性）

## 3. 隔离验收与同步

1. `/usr/bin/python3 -m py_compile scripts/e2e/suites/<suite>.py`
2. `timeout --kill-after=15s 240s /usr/bin/python3 scripts/run_e2e.py <domain> --jobs 1 2>&1 | tail -n 120`（迭代可加 `--app <prebuilt>`）
3. `timeout --kill-after=5s 60s bun run check`
4. 新增领域职责或截图产物同步 [scripts/README.md](../../../scripts/README.md)；覆盖范围变动核查 [test-invariants.md](../../../docs/agents/test-invariants.md)
