// Package asset 管理受管媒体 Blob（blobs）、项目素材记录（project_assets）、上传占位生命周期、生成元数据、本地衍生来源与文件导出
//
// 核心不变量：
//   - 底层媒体 Blob 以 rand.Text() 生成唯一标识落盘并由上层逻辑容器显式共享引用，仅在所有项目素材、资源库项与提示词附件均不再引用时回收 Blob 与磁盘文件
//   - 被节点内容、配置引用或生成版本阻塞占用的素材禁止删除；仅存在可分离历史输入引用（AI 生成输入或本地衍生来源输入）时须经确认分离后再删
//   - 本地衍生来源（asset_derivations / asset_derivation_inputs）与 AI 生成配方表物理分离；HasMetadata 严格仅表示存在 asset_metadata，HasDerivation 仅表示存在 asset_derivations
//   - 文本素材直接保存正文，不关联媒体 Blob
//
// 公开业务入口集中在 Service（媒体导入与上传流、受管视频同步单帧提取 PrepareVideoFrameMedia、文本素材读写、素材查询与预览、占用检查与安全删除、
// 生成元数据读写、本地衍生来源写入与查询 PreparedAssetDerivationStatements / GetAssetDerivation、
// 项目克隆语句构造 CloneProjectStatements、Blob 复用与孤儿清理、文件导出），
// 数据库迁移由 Migrations 提供
package asset
