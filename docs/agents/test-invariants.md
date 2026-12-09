# 核心业务不变量抽检参考清单

本文件沉淀了仓库三层测试（Go、TypeScript/Bun、Linux 无头桌面 E2E）对应的 19 项核心业务不变量，作为代码审查、重构回归与故障演练的抽检参考

## Go 后端与存储层（8 项）

| 编号 | 业务不变量 | 权威源码定位 | 覆盖测试包 / 用例 |
| --- | --- | --- | --- |
| Go#1 | 乐观并发控制：基于过期 `expected_revision` 保存草稿必须返回 `ErrDraftRevisionConflict`，禁止覆盖较新草稿 | [internal/node/config.go](../../internal/node/config.go) `(*Service).SaveNodeDraft` | `internal/node` (`TestDraftDefaultsRevisionAndConfigPersistence`) |
| Go#2 | 启动恢复双阶段边界：文本阶段先提交再通用扫描；提交期间中断且无 `RemoteTaskID` 的媒体任务必须收敛为 `uncertain` 并保持节点锁定，避免重复远端提交 | [internal/generation/recovery.go](../../internal/generation/recovery.go) `(*Service).scanInterruptedTasks` | `internal/generation` (`TestStartupReconcilesInterruptedTextAndUnidentifiedTasks`、`TestStartupRecoveryTwoPhaseBoundaryAC13`) |
| Go#3 | Blob 引用计数与安全回收：仅当 `project_assets`、库项及全部外部注册 holder checker 均归零时才允许回收 Blob 记录与磁盘文件 | [internal/asset/blob.go](../../internal/asset/blob.go) `(*Service).ReclaimUnreferencedBlobs` | `internal/asset` (`TestBlobSharingReclaimAndExternalHolders`) |
| Go#4 | 节点任务写锁：节点存在非终态生成任务时，草稿保存、内容替换、版本切换与删除等写边界必须被 `ErrNodeLocked` 拒绝 | [internal/generation/task.go](../../internal/generation/task.go) `EnsureNodeWritable` | `internal/generation` (`TestStartupReconcilesInterruptedTextAndUnidentifiedTasks`、`TestStartupRecoveryRemoteOutcomes`) |
| Go#5 | 单实例数据目录独占：同一 `dataDir` 仅允许单个活跃进程持有文件锁，第二实例必须在触碰 SQLite 前激活首实例并退出 | [internal/platform/single_instance.go](../../internal/platform/single_instance.go) `AcquireSingleInstance` | `internal/platform` (`TestSingleInstanceActivatesAndIsolatesAndFailsClosed`) |
| Go#6 | 文本流原子性与空白拦截：文本流失败、空白输出或被终止后严禁覆写节点原正文或归档新版本 | [internal/generation/engine_text.go](../../internal/generation/engine_text.go) `runText` | `internal/generation`、`internal/node` (`TestTextRunRejectsWhitespaceAndEmptyOutcomeWithoutArchiving`、`TestTextStreamFailuresAndLocks`) |
| Go#7 | 跨项目资源库授权隔离：`scope=project` 的媒体项、文本项与 `SavedPrompt` 仅允许所属 `project_id` 读取复用，跨项目访问必须返回 `ErrScopeMismatch` | [internal/library/service.go](../../internal/library/service.go) `authorizeScope` | `internal/library` (`TestAuthorizedSavedPromptReads`、`TestAuthorizedMediaItemReads`) |
| Go#8 | 项目级联删除原子性：存在非终态生成任务的项目禁止删除；事务回滚时不得执行 post-commit Blob 回收 | [internal/project/cleanup.go](../../internal/project/cleanup.go) `(*Service).DeleteProject` | `internal/project` (`TestDeleteProjectPreconditionsAndGuards`)、根包 (`TestAssembledProjectDeletionLifecycle`) |

## 前端状态与组件层（6 项）

| 编号 | 业务不变量 | 权威源码定位 | 覆盖测试文件 |
| --- | --- | --- | --- |
| TS#1 | 本地 dirty 保护与按实体串行保存：防抖输入或保存失败期间，本地尚未落盘的提示词输入不得被后端刷新快照覆盖，并在失败后支持原位重试 | [src/api/useEntityWriter.ts](../../src/api/useEntityWriter.ts) `useEntityWriter` | [tests/useEntityWriter.test.ts](../../tests/useEntityWriter.test.ts)、[tests/configurationNodeReuse.test.tsx](../../tests/configurationNodeReuse.test.tsx) |
| TS#2 | 统一后端撤销与撤销前冲刷屏障：按 `Ctrl+Z` 前通过 `canvasStore.flushBeforeUndo` 先提交待保存编辑，再由后端 `Undo` 栈按原子逆操作回滚版本切换与草稿变更 | [src/features/canvas/canvasStore.ts](../../src/features/canvas/canvasStore.ts) `flushBeforeUndo`、[internal/undo/commands.go](../../internal/undo/commands.go) `SelectNodeVersionWithConfig` | [tests/canvasStore.test.ts](../../tests/canvasStore.test.ts)、`internal/undo` |
| TS#3 | 参考配额准入评估：根据后端 `NodeDraft.reference_admission` 计算剩余参考名额与角色槽位，上传前复核准入并走 Go `pending` 媒体上传链路 | [src/features/configuration/draftFormHelpers.ts](../../src/features/configuration/draftFormHelpers.ts) `referenceKindAdmission` | [tests/referenceAdmission.test.ts](../../tests/referenceAdmission.test.ts)、[tests/configurationUploads.test.tsx](../../tests/configurationUploads.test.tsx) |
| TS#4 | 版本恢复选中一致性：重试应用版本配置前必须校验当前 `selected_version_id` 仍为目标版本，防止版本切换后将旧配置错写入草稿 | [src/features/canvas/canvasVersionCoordinator.ts](../../src/features/canvas/canvasVersionCoordinator.ts) `retryVersionConfig` | [tests/canvasVersionCoordinator.test.ts](../../tests/canvasVersionCoordinator.test.ts) |
| TS#5 | 外部状态快照引用稳定：`WorkspaceSaveCoordinator.publish` 在字段未变化时必须保持同一快照引用，避免 `useSyncExternalStore` 多余重渲染与循环刷新 | [src/features/workspace/workspaceSaveCoordinator.ts](../../src/features/workspace/workspaceSaveCoordinator.ts) `publish` | [tests/workspaceSaveCoordinator.test.ts](../../tests/workspaceSaveCoordinator.test.ts) |
| TS#6 | 查看器 `Escape` 分层关闭：打开元数据面板时首次按 `Escape` 先收起元数据面板，再次按 `Escape` 才关闭媒体查看器 | [src/features/media/MediaViewer.tsx](../../src/features/media/MediaViewer.tsx) `MediaViewer` | [tests/mediaViewer.test.tsx](../../tests/mediaViewer.test.tsx) |

## 无头桌面 E2E 层（5 项）

| 编号 | 业务不变量 | 权威源码定位 | 覆盖 E2E 套件 |
| --- | --- | --- | --- |
| E2E#1 | 退出落盘屏障前后端契约：GTK 退出路径触发 `window.kurobakoFlushPending?.()`，等待前端待保存视口落盘 SQLite 后才允许退出 | [desktop.go](../../desktop.go)、[src/features/workspace/useWorkspaceSave.ts](../../src/features/workspace/useWorkspaceSave.ts) | `single-instance`（[app_lifecycle.py](../../scripts/e2e/suites/app_lifecycle.py)） |
| E2E#2 | Linux 关闭窗口隐藏与托盘恢复：`OnClose` 拦截关闭并隐藏窗口至 `StatusNotifierItem` 托盘，经托盘菜单恢复原窗口 | [desktop.go](../../desktop.go) | `app_lifecycle`（[app_lifecycle.py](../../scripts/e2e/suites/app_lifecycle.py)） |
| E2E#3 | 媒体查看器舞台双层键盘焦点环：通过 Mutter `RemoteDesktop` 可信键盘事件聚焦后，亮暗媒体帧边缘像素对比度满足双层轮廓可见性；指针点击与文本键入不显示焦点环 | [src/styles/ui-primitives.css](../../src/styles/ui-primitives.css) `.media-viewer-stage:focus::after` 与 `src/lib/focusModality.ts` | `a11y_and_motion`（[a11y_and_motion.py](../../scripts/e2e/suites/a11y_and_motion.py)） |
| E2E#4 | 系统 `prefers-reduced-motion: reduce` 编辑器零位移即时卸载：GSettings 关闭动画后，双击文本节点打开/关闭编辑器无 `transform` 位移并即时完成卸载 | [src/features/canvas/TextEditor.tsx](../../src/features/canvas/TextEditor.tsx) `useReducedMotion` | `a11y_and_motion`（[a11y_and_motion.py](../../scripts/e2e/suites/a11y_and_motion.py)） |
| E2E#5 | 生产启动路径媒体驱动注册：`main.go` 装配路径必须真实调用 `RegisterMiniMaxMediaDrivers`，不依赖测试驱动覆盖即可完成生成闭环 | [main.go](../../main.go) | `generation_tasks`（[generation_tasks.py](../../scripts/e2e/suites/generation_tasks.py)） |
