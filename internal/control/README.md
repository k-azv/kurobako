# control

`control` 托管 Kurobako 桌面进程内的本机回环 HTTP/JSON 控制服务，与桌面 IPC 绑定平级消费 `internal/app` 装配的领域服务层

## 生命周期与鉴权

`Start` 在独立于媒体服务的 `127.0.0.1:0` 端口启动 HTTP 服务（暴露 `GET /v1/health` 与 `POST /v1/ops/<op>`），仅在领域服务就绪后原子落盘 `0600` 的 `control.json`；所有路由（含健康探测）均强制每次启动随机生成的 `Authorization: Bearer <token>` 常量时间鉴权，不接受 query/Cookie 传参，也不返回 `Access-Control-Allow-Origin`

`Server.CloseForQuit` 幂等协调不可逆退出：① 校令牌删除 `control.json` 并置 `IsClosing`（新请求立即返回 HTTP `503`）→ ② 取消等待唤醒上下文（`WaitDone`）唤醒全部在途 `task wait` → ③ 限时执行 `Shutdown` 并兜底 `Close`；被唤醒处理器通过脱离取消链路的 `SnapshotContext` 读取最终任务快照并返回 `desktop_shutting_down`

## 边界与验证

`Options.ActiveWorkspace` 按需向 WebView 拉取实时工作区快照（默认 `300ms` 超时，未就绪/首页/超时返 `null`），平时零 Push 上报；`control` 不直接导入 `github.com/egoist/mygo`、`locales`、`internal/cli` 或具体供应商实现包

`go test ./internal/control`（并发测试可加 `-race`）
