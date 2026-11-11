# platform

`platform` 提供 Kurobako 各业务模块共用的本地运行基础能力

## 存储

`OpenStore` 直接用 MyGo 官方 SQLite 插件打开 Go 连接，不需要注册页面插件。`Store.Query` 执行参数化查询，`Store.Transaction` 在同一把写锁下调用 `db.Transaction`，`Store.Migrate` 按版本记录 Schema 迁移

`Store.WithWrite` 为跨模块读取、检查与写入提供统一写锁作用域，回调将所获 context 传入嵌套写操作，事务沿用该作用域

`Store.StopWrites` 等待进行中的写事务结束，并让后续 `Store.Transaction` 返回 `ErrWritesStopped`。`Store.Close` 停止写入并关闭连接

## 资源变化

`Changes` 同时向进程内订阅者和前端 MyGo 事件 `resourceChanged` 发布 `Change`。业务操作在持久化成功后才调用 `Publish`。项目记录使用 `ProjectResource`，节点使用 `NodeResource`，素材使用 `AssetResource`

## 退出协调

`QuitCoordinator.Shutdown` 按顺序先执行待落盘状态保存；若保存失败则立即返回错误并保持数据库与订阅可用以便重试，仅当保存成功后才停止新写入、释放变化订阅并关闭数据库

## 可观测性

`NewTracer(module).Start(ctx, phase)` 创建 OpenTelemetry span，结束时写入 `kurobako.module`、`kurobako.phase`、`kurobako.result` 和 `kurobako.duration_ms`。SDK 与 OTLP 导出器由应用装配决定

## Linux WebKitGTK

`ConfigureWebKitGPU` 在 Linux 调用 `mygo.App.SetDMABUFRenderer(mygo.DMABUFRendererAuto)`。MyGo 只在已知能使用 DMA-BUF renderer 的主机启用，用户设置的 `WEBKIT_DISABLE_DMABUF_RENDERER` 保持优先

## 验证

```sh
go test ./internal/platform
```
