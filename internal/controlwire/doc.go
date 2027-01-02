// Package controlwire 提供零 GUI 依赖的本机控制通道共享契约与基础原语
//
// 职责：
//   - 数据目录解析（--data-dir > KUROBAKO_DATA_DIR > 平台默认目录）与 0700 目录收敛
//   - OS 级非阻塞文件锁原语与 kurobako.lock 持有态探测（供 platform 与 cli 共用）
//   - 0600 control.json 原子落盘、校验读取与令牌归属删除
//   - 禁用系统代理且仅拨号 loopback 的 HTTP 客户端构造
//   - 控制通道与 CLI 共用的 kurobako.cli/v1 信封、wire DTO、7 档退出码与公共错误注册表
//
// 核心不变量：
//   - 零内部业务包依赖，零传递依赖 github.com/egoist/mygo
//   - 所有导出 DTO 字段均显式声明 snake_case JSON 标签，响应 DTO 不含无类型 any
//
// 公开入口：
//   - ResolveDataDir / ResolveDataDirFrom / ResolvePathFrom / EnsurePrivateDir：数据目录与路径解析
//   - LockFile / UnlockFile / ProbeLockHeld / ErrLockUnavailable：跨平台文件锁原语
//   - Discovery / DiscoveryPath / WriteDiscoveryAtomic / ReadDiscovery / RemoveDiscoveryIfTokenMatches：发现文件读写
//   - NewLoopbackClient / ErrLoopbackOnly：禁用代理且拒绝重定向的回环 HTTP 客户端
//   - ExitCodeSpecs / ErrorSpecs / ResolveError / ExitCodeForError：退出码与错误表单一真相源
//   - NormalizePagination / SlicePage / SummarizeWaitTasks：分页与等待快照纯函数
//   - Envelope / ErrorEnvelope 与各域请求/响应 DTO（dto_*.go）
package controlwire
