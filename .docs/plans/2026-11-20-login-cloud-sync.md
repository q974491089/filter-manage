# 登录与云同步一期 Implementation Plan

**Goal:** 在 0.6.3 基线恢复安全账号登录，提供方案及全部有效 ICC 的手动云备份与合并恢复；全用户内容去重、持有证明、账号隔离和版本冲突保护。

**Architecture:** React 仅呈现登录及备份摘要；Rust 管理凭据、本机扫描、恢复事务和受控网络；Go market 维护账号备份 revision、暂存上传与文件引用；Worker 私有桶存储不可变 ICC，复用已有公开内容。冻结契约见 `.docs/api/cloud-sync.md`。

**Tech Stack:** React/TypeScript、Tauri/Rust（keyring windows-native、SHA256）、Go/pgx/PostgreSQL、Cloudflare Worker/R2。

## 分工与执行

- [x] React worker（仅 src/）：从 `34055a0` 与 `e10ae57` 提取登录 UI/生命周期/回归，接入现有 App；实现 cloud-sync modal 与冲突、账号变化保护，不覆盖现有颜色/预览功能。
- [x] Go worker（仅 API 仓库 server-go/ 与 docs/cloud-sync.md）：新 sync model/repo/service/API；在 market 注册；新 feature flag seeds；测试认证、manifest 校验、CAS、回执/持有证明契约、请求幂等；删除公共条目只解引用。
- [x] Worker worker（仅 API 仓库 worker/）：私有 binding、精确 token 授权、stat/upload/prove/read；内容校验、条件写与失败模式；Node 内存桶/并发测试，保持旧公开接口兼容。
- [x] 主 Agent（客户端 src-tauri/）：复用登录加固快照与测试，正确注册命令、环境取消、Windows keyring；新增 cloud_sync 模块及扫描/哈希、数据传输与本地事务恢复；同步契约/迭代。

## 关键验证与命令

- [x] 先加入真实策略失败用例再实现：同内容不同名、同名异内容、本机/云端版本变化、跨账号/环境提交拒绝、缺失 ICC/下载失败不改配置、默认颜色/自启保留、恢复规则引用映射。
- [x] Windows `cargo test --manifest-path src-tauri/Cargo.toml --lib --locked` 与 `cargo check --manifest-path src-tauri/Cargo.toml --all-targets --locked`。
- [x] `node --test src/lib/authLifecycle.test.mjs src/lib/authBridge.test.mjs` 及新增云同步回归；`npm run build`。
- [x] API `go test ./... -count=1`、`go vet ./...`；本机独立 PostgreSQL 专用库验证 schema/CAS/幂等，不连接远程库。
- [x] Worker `node --test` 模拟 R2，验证私有上传不进入公开桶、持有证明、token scope/对象绑定及重复保存一次。
- [x] 用本地模拟 HTTP/存储跨组件验证 prepare→upload/prove→commit→download→restore；禁止发送真实验证码/读取真实凭据；既有密钥和用户数据不改动。
- [x] 文档记录需要配置的新私有桶、默认关闭开关、尚未进行的真实账号/云端联调；开发完成不自动发正式版。

## 本地完成记录

2026-11-20：客户端 174 个 Rust 测试通过、3 项默认忽略，显式 native 跨组件回归 1 通过；前端 67 项回归及生产构建通过；Worker 115 项通过；Go 完整测试、真实本机 PG 集成和 vet 通过。审查补齐 settings 读改写事务、Default.icc 哨兵复用、空 store 默认快捷键、Unicode 全字符串小写、2032KiB manifest 预算及长任务重开后补读。自动化只保存并在下次软件启动生效，恢复路径不应用颜色。

真实私有桶/线上部署、邮箱发码与 GitHub 授权联调尚未执行，计划保留为本次开发依据，不作为已发布功能归档。

一期以整份快照+revision控制备份冲突，恢复为合并且冲突另名；不实现实时自动同步、实体增量合并、删除同步或跨环境对象物理 GC。
