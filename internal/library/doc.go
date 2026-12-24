// Package library 管理项目级（project）与全局级（global）可复用资源库，包含文件夹、媒体/文本资源项、已保存提示词配方与设定卡（Design Sheet）
//
// 核心不变量：
//   - 所有文件夹、资源项、已保存提示词与设定卡严格遵循归属作用域隔离（global 不绑定项目，project 须归属有效项目），禁止跨作用域或跨项目移动；节点复用时通过 GetAuthorizedMediaItem、GetAuthorizedTextItem、GetAuthorizedSavedPrompt 与 GetAuthorizedDesignSheet(s) 校验目标项目授权（全局条目可供任意项目取用，项目条目仅所属项目可取用），而 GetAssetItem、GetSavedPrompt 与 GetDesignSheet 仅按 ID 读取不做目标项目授权校验
//   - 文件夹层级禁止成环；单独调用 DeleteFolder 时非空文件夹不可删除，而删除整个项目时 DeleteProjectStatements 先删除该项目下的设定卡、已保存提示词与资源项，再解除项目文件夹父子关系并批量删除文件夹
//   - 删除资源项、已保存提示词、设定卡，或编辑设定卡移除媒体项并提交事务后，调用方须履行 ReclaimUnreferencedBlobs 提交后清理义务以复核候选 Blob 持有者并回收孤儿；若回收失败会向调用方返回错误，但已提交的删除或更新仍生效
//
// 装配约定：
//   - 应用初始化须在调用 CleanupIncompleteArchives 前执行 assets.RegisterBlobHolderChecker(libraries)，否则素材孤儿清理与持有者检查会漏掉资源库引用的 Blob
//
// 公开业务入口集中在 Service（资源库快照读取、素材与文本保存/导入/管理、文件夹管理、已保存提示词管理、设定卡管理，
// 授权读取方法 GetAuthorized*、项目删除语句构造 DeleteProjectStatements、项目克隆语句构造 CloneProjectStatements 与 BlobHolders），
// 数据库迁移由 Migrations 提供
package library
