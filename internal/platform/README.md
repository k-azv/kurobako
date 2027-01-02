# platform

`platform` 提供 Kurobako 各业务模块共用的本地运行基础能力

## 存储

`OpenStore` 用 MyGo 官方 SQLite 插件打开连接，文件库启用 WAL 与独立只读连接，`:memory:` 回退单连接；写作用域外的查询优先走只读连接，`Store.Transaction` 在同一把写锁下提交，`Store.Migrate` 按版本记录迁移

`Store.WithWrite` 为跨模块读取、检查与写入提供统一写锁作用域，回调 context 可传入嵌套写操作。`Store.WithRead` 是只读作用域：查询走独立连接且不等待写锁，每条 `SELECT` 读取提交时刻的 WAL 快照；因 `mygo/plugins/sqlite` 禁止在 `Query`/`Execute` 中执行 `BEGIN`/`ROLLBACK` 且 `Transaction` 固定为 `BEGIN IMMEDIATE`（只读连接不可用），多表或多分支一致性读快照须用单条 `WITH`/`JOIN` `SELECT`；该作用域在 `Store.StopWrites` 后仍可读取，在写作用域内复用外层上下文，独立只读作用域调用 `Store.Transaction` 或 `Store.WithWrite` 返回 `ErrReadOnlyScope`

`TouchProjectStatement(projectID, now)` 生成把 `projects.updated_at` 更新为毫秒时间戳 `now` 的单条 SQL，由内容写事务按业务语义与业务语句同批追加，同一事务对同一项目至多追加一次；项目时间推进只依赖显式语句，事务回滚、空写入或未命中记录保持原值

`EachIDBatch` 以 `IDBatchSize = 256` 为上限遍历并保持批次内顺序，`SQLPlaceholders` 生成对应占位符。`Store.StopWrites` 等待进行中的写事务并让后续写入返回 `ErrWritesStopped`，`Store.Close` 停止写入并关闭连接

`RebuildDatabaseOnSchemaMismatch` 在单实例锁取得后，用同一迁移清单在内存库构建基准，并按对象定义与 `schema_migrations` 版本集合比较正式库，只排除 `sqlite_*` 内部对象；任一失配即删除数据库及配套 WAL 文件并重建，检查失败返回启动错误并保留旧库

## 单实例所有权

`AcquireSingleInstance(dataDir, onActivate)` 取得 `kurobako.lock` 的 OS 级独占锁并启动仅绑定 `127.0.0.1` 的激活端点；锁文件在持有与释放期间保持同一 inode。已有实例时，调用方在有界窗口内读取端点，校验 loopback 后发送随机 token；运行实例确认后异步调用 `onActivate`，新进程返回 `(nil, false, nil)`

任一锁或端点步骤失败均返回错误，调用方必须中止启动；不同 `dataDir` 使用不同锁与端点。Unix `flock` 与 Windows `LockFileEx` 原语及 `kurobako.lock` 常量复用自 `internal/controlwire`，供 CLI 无侵入探测锁持有态；`Close` 关闭 listener 与文件、释放锁，不删除锁文件

## HTTP 回环守卫

`IsLoopbackURL` 只接受 `http`、`https` 下的 `localhost`、IPv4 loopback 与 IPv6 loopback 字面量。`WrapLoopbackTransport` 在每次 `RoundTrip` 前校验 URL，传入 `*http.Transport` 时克隆并强制 `Proxy = nil`，拨号前解析全部地址并拒绝任一非 loopback 结果

`NewLoopbackHTTPClient`、`NewHTTPClient`、`NewHTTPClientWithResponseHeaderTimeout` 与 `InstallLoopbackGuard` 安装的客户端共用跳转校验，启用守卫时拒绝跳出 loopback 的重定向；跳转链中任意一跳与初始请求的主机或协议不同时，携带请求体（非空 `Body` 或 `GetBody != nil`）的跨源跳转直接拒绝，其余无请求体跳转在后续每一跳移除 `Authorization`、`X-Api-Key`、`X-Goog-Api-Key` 与 `Cookie`。`KUROBAKO_LOOPBACK_ONLY=1` 可启用构造客户端时的默认守卫

`CredentialScope{BaseURL, AllowedHosts}` 与 `WrapCredentialScopedClient`（见 [http_guard.go](http_guard.go)）为动态下载 URL 首跳与跨源重定向提供凭据作用域守卫：同源（规范化 scheme + host:port）自动允许，`AllowedHosts` 仅放行 HTTPS 域名且通配符按点号边界匹配，拒绝 `*`、无点号后缀与带路径/凭据规则；包装客户端返回浅拷贝并清空 `Jar`，首跳 `RoundTrip` 对作用域外或已剥离链克隆请求并移除 `Authorization`、`X-Api-Key`、`X-Goog-Api-Key`、`Cookie`、`Proxy-Authorization`，`CheckRedirect` 在任意跳离开作用域或首跳 origin 后永久锁定剥离态，跳回源站或事后写入 `CookieJar` 也不恢复凭据；跨源跳转若携带请求体直接拒绝

## 资源变化

`Changes` 同时向进程内订阅者与前端 MyGo 事件 `resourceChanged` 发布 `Change`，业务操作只在持久化成功后调用 `Publish` 或 `PublishBatch`（单次加锁并去重）。资源常量包括 `ProjectResource`、`CanvasLayoutResource`（见 [画布节点](../project/README.md#画布节点)）、`NodeResource`、`AssetResource`、`LibraryResource` 与 `TaskResource`

## 退出协调

`QuitCoordinator.Shutdown` 先保存待落盘状态，成功后置 `done` 并执行可选的 `SetPreStop` 前置停服钩子（供本机控制通道在停写与关闭订阅前先删发现文件、唤醒在途等待并限时停服），再停止写入、关闭订阅、按序关闭全部 `io.Closer` 并关闭数据库；保存失败返回 `ErrQuitSaveFailed` 且不触发 `SetPreStop` 或释放任何资源，调用方必须保持应用可用并允许重试。桌面装配把任务引擎与媒体服务作为顺序 `io.Closer`，单实例锁最后释放；会话结束无法回滚时由桌面入口最先停服控制通道并强制释放资源

## 回环媒体服务

`NewMediaServer(root)` 创建受管目录，绑定 `127.0.0.1:0` 并生成进程内随机 token；`URL` 返回带 token 的预览地址，token 不写入数据库。服务只接受有效 token 的 `GET`、`HEAD` 与 `OPTIONS`，路径必须位于 `Root()` 内并由 `os.Root` 打开；无效 token 返回 `401`，缺失或越界返回 `404`。响应使用 `http.ServeContent`，对不可变文件与缩略图附带长期缓存头、`ETag` 与 Range 支持

`ThumbnailURL` 为最长边超过 512 像素的 JPEG/PNG 与 MP4/WebM 返回 `/thumb/<relativePath>`：图片按需缩放并缓存，同 key 并发去重，不支持格式或非标准方向时回退原图；视频封面仅在 Linux 与 macOS 启用，经 FFmpeg 截取首帧并复用 `os.Root` 句柄，受并发上限与 10 秒超时约束，失败时 `/thumb/` 返回 `404` 而不回退原视频。`ThumbnailSource` 与 `ThumbnailPaths` 供回收清理缓存

`RegisterOrigin` 登记可信前端 origin，已登记 origin 的媒体与预检响应包含 CORS 头；`/media/*` 与 `/thumb/*` 的 `GET`/`HEAD` 响应无论是否携带 `Origin` 均固定返回 `Vary: Origin`，防止画布普通 `<img>` 的强缓存响应污染图片编辑视口后续的 CORS 读取；`Assets.RegisterMediaOrigin` 登记 Workspace origin 供 Wavesurfer 跨源解码与图片编辑器读取。`Close` 关闭 listener、连接与目录句柄

`ReadJPEGEXIFOrientation`（见 [exif.go](exif.go)）以 1 MiB 扫描上限严格解析 JPEG APP1 TIFF `Orientation` 标签（`1..8`），供 [node](../node/README.md) 衍生尺寸校验与 [mediajob](../mediajob/README.md) 图片水印扶正共用

`/upload` 及子路径 `/upload/canvas-node`、`/upload/derived-image-node`、`/upload/image-inpaint-task`、`/upload/node-fill-empty`、`/upload/node-replace` 共用 token 与已授权 origin 校验，统一执行 `POST`/`OPTIONS` 守卫（`401`/`403`/`405`）；`/upload` 由 Assets 完成媒体入库，`/upload/image-inpaint-task` 流式读取 `multipart/form-data`（上限 `66 MiB`，仅含引导图 `guide`）并委托 `app.SubmitImageInpaintTask` 在单次 SQLite 写事务内建节点并提交后台任务（`image_angle` 经 `Nodes.SubmitImageAngleTask` RPC 提交），余下子路径交给 project 与 node 在单事务内完成素材、衍生来源与节点写入

## 可观测性与文件选择器

`NewTracer(module).Start(ctx, phase)` 创建 OpenTelemetry span，结束时写入模块、阶段、结果与耗时属性；SDK 与导出器由应用装配决定

应用在 MyGo 初始化前调用 `ConfigureFileDialogs`，Linux 默认设置 `GTK_USE_PORTAL=1`，已有环境变量值优先；文件选择经应用装配层的 `Dialog.Open`/`Dialog.Save`，剪贴板读取先取文件列表，没有时读取 PNG 图片流。`OnWillNavigate` 仅放行当前前端 origin 与 `mygo://localhost`

## Linux WebKitGTK

`ConfigureWebKitGPU` 在 Linux 调用 `mygo.App.SetDMABUFRenderer(mygo.DMABUFRendererAuto)`，仅已知可用主机启用，`WEBKIT_DISABLE_DMABUF_RENDERER` 优先。`ConfigureGTK3Window` 仅在 Linux amd64/arm64 生效，以 `RTLD_NOLOAD` 探测已加载 GTK 3，未加载时直接返回且不主动注入；开启 `app_paintable` 防止启动和切换显示缩放时外层窗口露出浅色底，在 `"draw"` 回调同步帧时钟刷新率并做写后读回自校验（防止高刷屏拖拽退化回 60Hz），Wayland 高缩放时补发 `wl_surface.damage`（防止合成器漏重绘）。MyGo 切换至 GTK 4 后移除

## 验证

`go test ./internal/platform`
