// Package control 托管 Kurobako 桌面进程内的本机回环 HTTP/JSON 控制服务
//
// 职责：
//   - 在独立于 MediaServer 的 127.0.0.1:0 端口暴露 GET /v1/health 与 POST /v1/ops/<op>
//   - 仅在领域服务就绪后原子发布 0600 control.json，退出时校验令牌归属后删除
//   - 通过泛型 registerOp 统一执行 Bearer 鉴权、closing 503 拒绝、4 MiB 请求体限制与 JSON 编解码
//   - 维护与有界快照读上下文分离的等待唤醒上下文，配合 QuitCoordinator 实现幂等限时停服
//
// 核心不变量：
//   - 所有路由（含 /v1/health）均强制随机 Authorization: Bearer <token> 常量时间鉴权
//   - 不返回 Access-Control-Allow-Origin，不接受 query/Cookie 传参
//   - 零直接导入 github.com/egoist/mygo、locales、internal/cli 及具体供应商实现包
//
// 公开入口：
//   - Options、Server、Start：启动本机回环控制服务并发布 control.json
//   - (*Server).CloseForQuit：幂等限时唤醒等待并回收监听与发现文件
//   - ErrDesktopShuttingDown：停服期间拒绝或中断请求的哨兵错误
package control
