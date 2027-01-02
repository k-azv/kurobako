# controlwire

`controlwire` 是零 GUI 依赖的纯 Go 叶包，为 [platform](../platform/README.md)、[control](../control/README.md)、[cli](../cli/README.md) 与 [cliinstall](../cliinstall/README.md) 提供本机控制通道共享契约、目录/锁原语与公共错误注册表

## 数据目录与发现文件

`ResolveDataDir`（及可注入工作目录的 `ResolveDataDirFrom`）按唯一优先级 `--data-dir` > `KUROBAKO_DATA_DIR` > 平台默认目录解析用户数据目录；正式版默认使用 `Kurobako`，开发态默认使用 `Kurobako Dev`；`EnsurePrivateDir` 将目录权限收敛为 `0700`

`Discovery`（带 `DiscoverySchemaVersion = 1`）由服务端就绪后通过 `WriteDiscoveryAtomic` 原子写入 `0600` 的 `control.json`，由 CLI 通过 `ReadDiscovery` 读取，并在退出时通过 `RemoveDiscoveryIfTokenMatches` 校验令牌归属后删除，防止误删继任实例文件；`LockFile`、`UnlockFile` 与 `ProbeLockHeld` 与 `platform` 共用 `kurobako.lock`，供 CLI 非阻塞探测运行态且不触发窗口激活

## 回环传输与契约

`NewLoopbackClient` 强制禁用系统 HTTP 代理并仅拨号 loopback；`Envelope[T]`、`ErrorEnvelope`、`APIError` 与 `ErrorIssue` 承载 `kurobako.cli/v1` 单行 JSON 契约，请求体上限为 `MaxRequestBytes`（`4 MiB`）

`ExitCodeSpecs`、`ErrorSpecs`、`ResolveError` 与 `ExitCodeForError` 维护全量公共错误码、7 档退出码、重试性与客观英文提示，供 `control` 与 `cli` 共用单一真相源

## 验证

`go test ./internal/controlwire`
