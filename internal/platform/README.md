# platform

`platform` 提供 Kurobako 各业务模块共用的本地运行基础能力

## 存储

`OpenStore` 直接用 MyGo 官方 SQLite 插件打开 Go 连接，不需要注册页面插件。文件库初始化启用 `PRAGMA journal_mode=WAL`、`synchronous=NORMAL`、`temp_store=MEMORY`、`cache_size=-32000` 并开启独立只读连接 `reader`（`:memory:` 回退单连接）。写作用域外的 `Store.Query` 与 `Store.WithRead` 优先走只读连接，不抢占写锁；`Store.Transaction` 在同一把写锁下调用 `db.Transaction`，`Store.Migrate` 按版本记录 Schema 迁移

`Store.WithWrite` 为跨模块读取、检查与写入提供统一写锁作用域，回调将所获 context 传入嵌套写操作，事务沿用该作用域

`Store.WithRead` 标记不允许写入的只读作用域：文件库上的查询走独立 `reader` 连接而不等待 `Store.WithWrite`，每条 `SELECT` 语句各自读取提交时刻的原子 WAL 快照（跨表一致性读取通过单条联表查询完成）；`:memory:` 无独立读连接，直接复用主连接。它可在 `Store.StopWrites` 后继续使用，并在 `Store.WithWrite` 或嵌套 `Store.WithRead` 作用域内直接复用外层上下文。由 `Store.WithRead` 新建的独立读作用域调用 `Store.Transaction` 或 `Store.WithWrite` 返回 `ErrReadOnlyScope`，复用的外层写作用域保持写入能力

`platform.EachIDBatch` 以 `IDBatchSize = 256` 为上限遍历 ID，保持批次内顺序；`platform.SQLPlaceholders` 生成与 ID 批次长度对应的参数占位符

`Store.StopWrites` 等待进行中的写事务结束，并让后续 `Store.Transaction` 与 `Store.WithWrite` 返回 `ErrWritesStopped`；停止写入后独立执行的 `Store.WithRead` 仍可读取。`Store.Close` 停止写入并关闭连接

`RebuildDatabaseOnSchemaMismatch(ctx, dbPath, migrations)` 在启动入口取得单实例锁后，用同一迁移清单在临时 `:memory:` 数据库构建当前 Schema 基准，并按排序后的应用对象定义与有序 `schema_migrations` 版本集合比较正式库。对象查询只排除名称匹配 `sqlite_*` 的 SQLite 内部对象，其他额外应用对象同样计入失配。表、列、索引、约束或版本集合任一失配时，关闭连接后删除数据库及 `-wal`、`-shm`、`-journal` 配套文件，再按同一清单重建

基准构建、打开、查询、结果解码或关闭失败直接返回启动错误并保留旧库。缺少 `schema_migrations` 表由成功的 Schema 对象查询确认后按结构失配处理

## 单实例所有权

`AcquireSingleInstance(dataDir, onActivate)` 在用户数据目录取得 `kurobako.lock` 的 OS 级独占锁，并启动仅绑定 `127.0.0.1` 的激活端点。锁文件在持有和释放期间不删除、不重命名，保持同一 inode

同一目录已有实例时，调用方在有界窗口内读取锁文件端点，校验主机为 loopback 后发送随机 token。运行实例确认 token 后返回 `ok` 并异步调用其 `onActivate`，新进程返回 `(nil, false, nil)`

目录创建、锁文件打开、锁操作或端点校验失败均返回错误，调用方必须中止启动。不同 `dataDir` 使用不同锁文件与端点，可并发运行

Unix 使用 `flock` 非阻塞独占锁，Windows 使用 `LockFileEx` 锁定固定高偏移区间。`Close` 关闭 listener、释放锁并关闭文件，不删除锁文件

## HTTP 回环守卫

`IsLoopbackURL` 只接受 `http`、`https` 协议下的 `localhost`、IPv4 loopback 与 IPv6 loopback 字面量。`WrapLoopbackTransport` 在每次 `RoundTrip` 前校验 URL；传入 `*http.Transport` 时克隆该 transport，并强制 `Proxy = nil` 与 `DialContext = dialLoopbackOnly`，拨号前解析全部地址并拒绝任一非 loopback 结果

`NewLoopbackHTTPClient`、`NewHTTPClient`、`NewHTTPClientWithResponseHeaderTimeout` 与 `InstallLoopbackGuard` 安装的默认客户端共用跳转校验。启用回环守卫时拒绝跳出 loopback 的重定向。跳转链中任意一跳与初始请求的主机或协议不同时，从该跳起后续每一跳都会移除 `Authorization`、`X-Api-Key`、`X-Goog-Api-Key` 与 `Cookie`，包括最终回到初始源。`InstallLoopbackGuard` 启用进程默认守卫并包装 `http.DefaultTransport`，`KUROBAKO_LOOPBACK_ONLY=1` 也可启用构造客户端时的默认守卫

## 资源变化

`Changes` 同时向进程内订阅者和前端 MyGo 事件 `resourceChanged` 发布 `Change`。业务操作在持久化成功后才调用 `Publish` 或 `PublishBatch`（单次加锁并去重批量变更）。项目记录使用 `ProjectResource`，位置变化使用 `CanvasLayoutResource`（见 [画布节点](../project/README.md#画布节点)），节点使用 `NodeResource`，素材使用 `AssetResource`，资源库使用 `LibraryResource`，生成任务使用 `TaskResource`；任务更新的 `ID` 为任务 ID，状态变化使用 `created` 或 `updated`

## 退出协调

`QuitCoordinator.Shutdown` 先执行待落盘状态保存，保存成功后才设置已完成标记、调用 `store.StopWrites()`、关闭变化订阅、按顺序关闭全部 `io.Closer` 并关闭数据库。保存失败时返回包裹 `ErrQuitSaveFailed` 的错误，且不停止写入、不关闭订阅、媒体服务或数据库，调用方必须保持应用可用并在恢复调度器后允许重试

桌面装配把 generation 任务引擎与媒体服务作为顺序 `io.Closer`，因此保存成功后的资源释放会先取消并等待任务 worker 退出，再关闭媒体服务与数据库；单实例锁在协调器完成之后释放。保存失败不会触发这些 `Close` 调用。系统会话结束无法回滚时由桌面入口在记录保存错误后强制释放资源

## 回环媒体服务

`NewMediaServer(root)` 创建受管媒体目录，绑定 `127.0.0.1:0` 取得系统分配的端口，并为当前进程生成随机访问 token。`URL(relativePath)` 返回带 token 的受控预览地址，token 不写入数据库

服务只接受带有效 token 的 `GET`、`HEAD` 和 `OPTIONS` 请求。文件路径必须位于 `Root()` 内并通过 `os.Root` 打开；缺少或错误 token 返回 `401`，不存在或越出根目录的路径返回 `404`。响应使用 `http.ServeContent`，对不可变受管文件与缩略图附带 `Cache-Control: private, max-age=31536000, immutable` 与 `ETag`（支持 `If-None-Match` 304），并支持 Content-Type、Content-Length 与 Range 请求（单段返回 `206`、`Accept-Ranges: bytes` 和 `Content-Range`，多段返回 `multipart/byteranges`）

`ThumbnailURL(relativePath, mimeType, width, height)` 为最长边超过 512 像素的 JPEG/PNG 受管图片以及 `video/mp4`、`video/webm` 受管视频返回 `/thumb/<relativePath>` 地址。图片在纯 Go 中按需缩放并落盘缓存为 `.thumb.jpg` / `.thumb.png`（同 key 并发去重，不支持格式或非标准方向时安全回退原图）；视频封面仅在支持向子进程继承文件描述符的 Linux 与 macOS 启用，其他平台对视频返回空地址并沿用原始视频预览；视频通过 FFmpeg 截取首帧并落盘为 `.thumb.jpg`，输入复用 `os.Root` 已打开的文件描述符以保证尾部 `moov` 可 seek 且不绕过受管目录边界，缩放后宽高均不小于 1 像素且不超过 512，生成受服务级并发上限与独立 10 秒超时约束，排队等待并发槽位时随最后一个等待请求取消而退出，失败时 `/thumb/` 返回 `404` 而不回退原始视频字节。`ThumbnailSource` 与 `ThumbnailPaths` 供素材回收流程识别并清理关联缩略图缓存

`RegisterOrigin(origin)` 登记可信前端 origin。已登记 origin 的媒体 `GET`、`HEAD` 与预检响应包含 `Access-Control-Allow-Origin`、`Vary: Origin` 及 Range 相关暴露头，未登记 origin 不获得 CORS 授权。`Assets.RegisterMediaOrigin` 通过业务绑定登记当前 Workspace origin，供共用查看器中的 Wavesurfer 以 `fetch` 解码回环音频

`Close` 关闭 listener、活动连接与受管目录句柄。应用装配将 `MediaServer` 传给 `QuitCoordinator`，明确退出时释放端口

## 可观测性

`NewTracer(module).Start(ctx, phase)` 创建 OpenTelemetry span，结束时写入 `kurobako.module`、`kurobako.phase`、`kurobako.result` 和 `kurobako.duration_ms`。SDK 与 OTLP 导出器由应用装配决定

## 文件选择器

应用在 MyGo 初始化前调用 `ConfigureFileDialogs`，在 Linux 为当前进程默认设置 `GTK_USE_PORTAL=1`，已有环境变量值保持优先。GTK 的 `GtkFileChooserNative` 通过 XDG Desktop Portal 请求当前桌面配置的文件选择后端，界面随桌面环境及其后端版本变化；Portal 不可用时由 GTK 回退到内置选择器

图片选择、媒体导入与替换、参考素材导入和导出保存统一通过应用装配层的 `desktopFiles` 调用 MyGo `Dialog.Open` / `Dialog.Save`，共用上述选择机制

`desktopFiles.ReadClipboardMedia(ctx)` 先读取剪贴板文件列表并筛选常见媒体扩展名；没有文件列表时读取 PNG 图片流并导出临时文件。无可用媒体时返回空列表。桌面窗口的 `OnWillNavigate` 仅放行当前前端 origin 与内部 `mygo://localhost` 地址，其余导航由宿主阻止

## Linux WebKitGTK

`ConfigureWebKitGPU` 在 Linux 调用 `mygo.App.SetDMABUFRenderer(mygo.DMABUFRendererAuto)`。MyGo 只在已知能使用 DMA-BUF renderer 的主机启用，用户设置的 `WEBKIT_DISABLE_DMABUF_RENDERER` 保持优先

`ConfigureGTK3Window(nativeHandle)` 仅在 `linux/amd64` 与 `linux/arm64` 生效（其余平台为空操作）。实现通过 `purego.Dlopen(..., purego.RTLD_NOW|0x4)`（`RTLD_NOLOAD`）探测进程内已加载的 `libgtk-3.so.0`、`libgdk-3.so.0`、`libglib-2.0.so.0`、`libgobject-2.0.so.0` 与 `libcairo.so.2`；若 `libgtk-3.so.0` 未加载则直接返回，不主动注入 GTK 3

当宿主窗口通过 `g_type_check_instance_is_a(..., gtk_widget_get_type())` 校验后，函数调用 `g_object_ref` 持有临时引用，并通过 `g_idle_add` 派发至 GTK 主线程设置 `gtk_widget_set_app_paintable(..., true)`、连接 `"draw"` 信号后释放该引用。`"draw"` 回调在窗口关联有效 `GdkWindow` 时执行以下处理：

- **帧时钟刷新率同步**：读取 `GdkWindow` 所在显示器的 `gdk_monitor_get_refresh_rate`，对 `GdkFrameTimings.refresh_interval` 候选偏移（`56`、`48`）执行写后读回自校验（全部不匹配时永久禁用后续写入），并将 `GdkFrameClock` 历史窗口（当前帧及前溯最多 `16` 帧，共最多 `17` 帧槽位）统一至显示器刷新间隔
- **Wayland HiDPI 表面损伤补发**：通过 `RTLD_NOLOAD` 可选探测 `libwayland-client.so.0`（`wl_proxy_marshal_array`）与 `gdk_wayland_window_*` 符号；当窗口处于 Wayland 且缩放因子 `>= 2` 时，按 `cairo_clip_extents` 逻辑坐标范围补发 `wl_surface.damage`（opcode `2`）

当 MyGo 1.0 切换至 GTK 4（GSK、原生 GPU 帧回调与 `wp_fractional_scale_v1`）后，移除 `ConfigureGTK3Window` 及其实现与测试文件

## 验证

```sh
go test ./internal/platform
```

测试覆盖迁移原子性、退出顺序、旧库清理、同目录激活与释放重取、锁异常 fail-closed 及不同数据目录隔离

`/upload` 及其子路径 `/upload/canvas-node`、`/upload/node-fill-empty`、`/upload/node-replace` 共用 token 校验与同一份已授权 origin 集合，并统一执行 `POST`/`OPTIONS` 方法与 CORS 预检守卫；缺少 token 返回 `401`，未登记 origin 返回 `403`，其他方法返回 `405`。`/upload` 由 Assets 完成配置参考素材的图片、视频和音频校验与入库；子路径把请求流分别交给 project 的 `CreateCanvasNodeFromMediaReader` 与 node 的 `FillEmptyNodeFromMediaReader`、`SetNodeMediaFromReader`，由业务模块在单事务内完成素材与节点写入。媒体读取与上传共用同一份已授权 origin 集合
