# 核心业务不变量抽检参考清单

本文件沉淀了仓库三层测试（Go、TypeScript/Bun、Linux 无头桌面 E2E）对应的 19 项核心业务不变量，作为代码审查、重构回归与故障演练的抽检参考

## Go 后端与存储层（8 项）

| 编号 | 业务不变量 | 权威源码定位 | 覆盖测试包 / 用例 |
| --- | --- | --- | --- |
| Go#1 | 乐观并发控制：基于过期 `expected_revision` 保存草稿必须返回 `ErrDraftRevisionConflict`，禁止覆盖较新草稿 | [internal/node/draft.go](../../internal/node/draft.go) `(*Service).SaveNodeDraft` | `internal/node` (`TestDraftDefaultsRevisionAndConfigPersistence`) |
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
| TS#1 | 草稿并发合并门禁：保存或冲突读回在途期间，本地新增的提示词或连线编辑不得被旧服务端快照整份覆盖丢失 | [src/features/configuration/draftPersistence.ts](../../src/features/configuration/draftPersistence.ts) `reconcileServerSnapshot` | [tests/nodeDraftController.core.test.ts](../../tests/nodeDraftController.core.test.ts) |
| TS#2 | 分域耦合撤销安全边界：应用版本配置期间若发生新的本地独立编辑，不得绑定 coupled undo，避免画布级撤销误回退用户新编辑 | [src/features/configuration/draftControllerUndo.ts](../../src/features/configuration/draftControllerUndo.ts) `applyVersionConfig` | [tests/nodeDraftController.undo.test.ts](../../tests/nodeDraftController.undo.test.ts) |
| TS#3 | 参考配额并发预占扣减：计算剩余参考名额时必须扣除在途上传预占数 `reservedCount`，防止并发上传突破模型媒体上限 | [src/features/configuration/referenceAdmission.ts](../../src/features/configuration/referenceAdmission.ts) `referenceKindAdmission` | [tests/referenceAdmission.test.ts](../../tests/referenceAdmission.test.ts) |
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
