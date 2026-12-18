// Package minimax 提供 MiniMax 全模态厂商实现：预设站点、内置媒体模型纯数据能力声明、六套调用粒度媒体协议、账号级探针与预上传文件缓存
//
// 包职责与边界：
//   - Register 是向全局 generation.Registry 注册协议、内置模型与预设的唯一入口，不注册任何文本 LLM 协议
//   - 纯数据声明覆盖视频/图片/音频 20 个内置媒体模型与协议通用能力，参数选项与约束严格对齐 MiniMax 一手 API 事实
//   - 六个调用粒度协议分别为 session 无关的 video-v1、video-v2、image、image-v1、tts、music；Submit 仅发请求或返回 DirectOutput{URL}，不在内部下载同步直出产物，协议内零 req.ModelID 硬编码分支
//   - FileUploader 通过 POST /v1/files/upload 换取 mm_file://<file_id>，并在 <dataDir>/minimax_upload_cache.json 维护跨项目跨重启的 6 天 TTL 磁盘缓存（目录 0700、文件 0600 原子写）
//   - 预上传缓存键固定为 (provider_id, conn_fingerprint, blob_id, purpose) 长度前缀确定键；缓存损坏静默清空重建，绝不影响配置只读保护态
package minimax
