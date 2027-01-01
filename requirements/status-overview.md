# 状态概览

> **真相源**：`stories/*/MEDIA-US-*.md` 的 YAML `status`。本页按该字段派生，有冲突以 YAML 为准并修正本页。排期见[路线图](roadmap.md)，能力范围见[能力矩阵](capability-matrix.md)，证据分层见[验收记录](verification-report.md)。

2026-12-24 复核。平台按 [D-19](decisions.md#d-19登录用户经平台积分生图移除用户自配供应商) 托管模型，用户登录后使用后台发放的积分生成图片。未登录时仍可浏览灵感、编辑草稿和管理本机作品。移动和支付按 [D-21](decisions.md#d-21移动与支付的隔离验收) 恢复隔离验收。管理端按 [D-22](decisions.md#d-22管理端改用共享工作台) 改用共享工作台，代码和隔离环境的验收已完成，还没有部署到任何正式环境。未变更正式服务。

| 状态           |   数量 | 说明                                                                                                                                      |
| -------------- | -----: | ----------------------------------------------------------------------------------------------------------------------------------------- |
| ✅ Done        |     16 | 已合并且范围内验收通过                                                                                                                    |
| 🚧 In Progress |     17 | 桌面、移动、队列、支付、平台同步、统一登录自托管、Cloudflare 联合部署、管理端共享工作台、图文成片、创作台、灵感库、图片并发上限和普通用户 |
| 👀 In Review   |      1 | 多模态正式验收                                                                                                                            |
| ⬜ Backlog     |      9 | 媒体生产路线（D-24、D-25、D-27），尚未开工                                                                                                |
| 🚫 Blocked     |      1 | 原图同步等待托管服务与双物理设备                                                                                                          |
| **合计**       | **44** | 不含模板和上游故事                                                                                                                        |

## 按 Epic 索引

### [工作区与静态发布](epics/MEDIA-EPIC-001.md)

- ✅ [MEDIA-US-001 多项目开发工作区](stories/platform/MEDIA-US-001-nx-workspace.md)
- ✅ [MEDIA-US-004 Cloudflare 静态部署与平台生成入口](stories/platform/MEDIA-US-004-cloudflare-edge-deployment.md)
- 🚧 [MEDIA-US-005 Tauri 本地安装版](stories/platform/MEDIA-US-005-tauri-desktop.md)
- ✅ [MEDIA-US-006 国内自建服务与 IP HTTPS 部署](stories/platform/MEDIA-US-006-self-hosted-deployment.md)
- ✅ [MEDIA-US-007 首次访问后台初始化](stories/platform/MEDIA-US-007-installation.md)
- 🚧 [MEDIA-US-008 平台统一登录的自托管子应用](stories/platform/MEDIA-US-008-self-sso-hosted.md)
- 🚧 [MEDIA-US-010 Cloudflare 上的联合部署](stories/platform/MEDIA-US-010-cloudflare-joint.md)

### [媒体生成](epics/MEDIA-EPIC-002.md)

- ✅ [MEDIA-US-108 平台积分生图与额度](stories/generation/MEDIA-US-108-platform-generation.md)
- ✅ [MEDIA-US-109 平台生图服务端任务与刷新续接](stories/generation/MEDIA-US-109-relay-durable-task.md)
- ✅ [MEDIA-US-102 图片生成与本机交付](stories/generation/MEDIA-US-102-image-generation.md)
- 🚧 [MEDIA-US-106 图片提示词灵感库与一键套用](stories/generation/MEDIA-US-106-prompt-gallery.md)
- 🚧 [MEDIA-US-110 PGMQ 生成任务队列 PoC](stories/generation/MEDIA-US-110-pgmq-task-queue-poc.md)
- 🚧 [MEDIA-US-107 移动设备能力验收](stories/generation/MEDIA-US-107-mobile-verification.md)
- 👀 [MEDIA-US-111 TTS、ASR 与音乐/视频生成](stories/generation/MEDIA-US-111-multimodal-generation.md)
- ⬜ [MEDIA-US-112 真实视频供应商的异步任务](stories/generation/MEDIA-US-112-async-video-providers.md)
- ⬜ [MEDIA-US-113 图生视频与多素材参考](stories/generation/MEDIA-US-113-reference-media.md)
- ⬜ [MEDIA-US-114 真实音乐与音效供应商](stories/generation/MEDIA-US-114-music-and-sound-effects.md)
- ⬜ [MEDIA-US-115 生成内容的 AI 标识](stories/generation/MEDIA-US-115-ai-content-label.md)
- 🚧 [MEDIA-US-116 图文成片](stories/generation/MEDIA-US-116-image-text-video.md)
- 🚧 [MEDIA-US-117 创作台](stories/generation/MEDIA-US-117-creation-desk.md)

### [账户、作品库与业务管理](epics/MEDIA-EPIC-003.md)

- ✅ [MEDIA-US-201 Supabase 账号与资源授权](stories/account/MEDIA-US-201-sessions.md)
- ✅ [MEDIA-US-202 本地图片作品与任务历史](stories/account/MEDIA-US-202-library.md)
- ✅ [MEDIA-US-203 跨用户业务后台管理](stories/account/MEDIA-US-203-business-admin.md)
- ✅ [MEDIA-US-204 本地作品检索与按需预览](stories/account/MEDIA-US-204-library-search.md)
- ✅ [MEDIA-US-206 后台积分管理](stories/account/MEDIA-US-206-credit-admin.md)
- ✅ [MEDIA-US-207 后台管理员账户资料与身份菜单](stories/account/MEDIA-US-207-admin-account-profile.md)
- ✅ [MEDIA-US-208 Supabase 后台直连与特权操作边界](stories/account/MEDIA-US-208-supabase-admin-boundary.md)
- 🚧 [MEDIA-US-205 平台支付、退款与生产运维](stories/account/MEDIA-US-205-platform-billing.md)
- ⬜ [MEDIA-US-211 按规格计积分与平台成本上限](stories/account/MEDIA-US-211-usage-based-credits.md)
- 🚧 [MEDIA-US-212 图片并发上限与后台设置](stories/account/MEDIA-US-212-image-concurrency-limit.md)
- 🚧 [MEDIA-US-213 Media 接受普通用户](stories/account/MEDIA-US-213-public-users.md)

### [本地优先与跨设备同步](epics/MEDIA-EPIC-004.md)

- ✅ [MEDIA-US-301 浏览器本地草稿与图片持久化](stories/local-first/MEDIA-US-301-browser-persistence.md)
- ✅ [MEDIA-US-302 多端草稿同步与冲突处理](stories/local-first/MEDIA-US-302-draft-sync.md)
- 🚧 [MEDIA-US-303 平台账号与同步管理](stories/local-first/MEDIA-US-303-sync-targets.md)
- 🚫 [MEDIA-US-305 图片原文件同步到平台 Supabase](stories/local-first/MEDIA-US-305-supabase-image-sync.md)

### [管理端共享工作台](epics/MEDIA-EPIC-005.md)

- 🚧 [MEDIA-US-009 工作台命令服务、数据库安装和部署](stories/platform/MEDIA-US-009-workbench-service.md)
- 🚧 [MEDIA-US-209 管理端新外壳与运营页](stories/account/MEDIA-US-209-admin-shell-operations.md)
- 🚧 [MEDIA-US-210 管理端成员、角色和登录](stories/account/MEDIA-US-210-admin-members-sign-in.md)
- 🚧 [MEDIA-US-309 提示词模板走分支和合并](stories/local-first/MEDIA-US-309-template-workbench.md)
- 🚧 [MEDIA-US-310 能力目录、供应商密钥和任务台账](stories/local-first/MEDIA-US-310-capability-workbench.md)

### [项目与成片](epics/MEDIA-EPIC-006.md)

- ⬜ [MEDIA-US-401 项目、镜头与角色资产](stories/projects/MEDIA-US-401-project-and-assets.md)
- ⬜ [MEDIA-US-402 创作画布与批量生成](stories/projects/MEDIA-US-402-canvas-and-batch.md)
- ⬜ [MEDIA-US-403 时间线剪辑、字幕与成片导出](stories/projects/MEDIA-US-403-timeline-and-export.md)
- ⬜ [MEDIA-US-404 创作助手](stories/projects/MEDIA-US-404-creation-agent.md)

## 未完成验收与关闭条件

44 条故事共 494 条 AC，320 条已通过（✅）、42 条部分通过（⚠️）、132 条待验（⬜）。其中 96 条待验 AC 属于 9 条尚未开工的 Backlog 故事，不列入下表。下表是其余故事里仍有未通过 AC 的十八条。

| 故事                                                                             | 未通过的 AC   | 关闭所需证据                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [005 桌面安装](stories/platform/MEDIA-US-005-tauri-desktop.md)                   | 1、5          | 干净的 Apple Silicon Mac 首装、Developer ID 签名、公证、正式包升级和重装。本地签名重装已复验。                                                                                                                           |
| [008 统一登录自托管](stories/platform/MEDIA-US-008-self-sso-hosted.md)           | 3–6           | 目标环境经实际入口和网关复验；正式数据副本、真实浏览器双设备续接和写入后回迁。自托管环境真实打 tag 发布一次，期间请求不失败，起不来时线上不变，能一条命令退回。联合部署撤权后，Web 和 Admin 在真实实时服务上断开和重连。 |
| [010 Cloudflare 联合部署](stories/platform/MEDIA-US-010-cloudflare-joint.md)     | 8、9          | 部署到真实的 Cloudflare 和平台环境，走通登录、生成和工作台；发布新版本再退回一次。                                                                                                                                       |
| [106 灵感库](stories/generation/MEDIA-US-106-prompt-gallery.md)                  | 15            | 桌面浏览器配真实的系统中文输入法，在首页快捷输入里组字时按回车只选字，选完再按一次才打开创作页。                                                                                                                         |
| [107 移动](stories/generation/MEDIA-US-107-mobile-verification.md)               | 1–3           | 真实中文输入法、焦点、粘贴与生成参数，实际离线、系统文件下载及存储受限后的恢复。                                                                                                                                         |
| [110 PGMQ](stories/generation/MEDIA-US-110-pgmq-task-queue-poc.md)               | 5、9、10      | 目标运行时长任务、双区域故障演练及幂等、成本和切换评审。继续使用 Durable Object。                                                                                                                                        |
| [111 多模态](stories/generation/MEDIA-US-111-multimodal-generation.md)           | 3–6           | T065 要求的正式账号、发布 UUID、离线资源摘要和四类真实供应商结果。音乐和视频还要先补供应商协议，见 112、114。                                                                                                            |
| [116 图文成片](stories/generation/MEDIA-US-116-image-text-video.md)              | 9–13、16–19   | 网页版可以导出。缺 Windows、Safari 和安装版的真机记录，AI 标识，真实配音的一条成片，以及 Cloudflare 和自建部署上的播放记录。                                                                                             |
| [117 创作台](stories/generation/MEDIA-US-117-creation-desk.md)                   | 10、13–26     | 桌面浏览器配真实的系统中文输入法，组字时按回车和 Ctrl/⌘ + 回车不提交、不丢字，选完字后提交一次。阶段 B 连续生成还没有开工，212 的服务端上限代码已写完。                                                                  |
| [205 支付退款](stories/account/MEDIA-US-205-platform-billing.md)                 | 6             | 正式商户、生产账本及真实购买、消费、退款、对账。需要另外授权。                                                                                                                                                           |
| [212 图片并发上限](stories/account/MEDIA-US-212-image-concurrency-limit.md)      | 16、17        | 目标自建服务器上实测同时接几个任务；三种部署各验一遍上限，Cloudflare 那边用 SQL 改。                                                                                                                                     |
| [213 普通用户](stories/account/MEDIA-US-213-public-users.md)                     | 1、11、13、14 | 数据库、接口和页面写完，用例用替身通过；还差整套容器的回归，最后和真实的登录平台一起验收。                                                                                                                               |
| [303 平台同步](stories/local-first/MEDIA-US-303-sync-targets.md)                 | 5、6          | 同一账号两台物理设备、正式 Web 与 macOS Tauri、平台授权、配额及恢复。                                                                                                                                                    |
| [305 原图同步](stories/local-first/MEDIA-US-305-supabase-image-sync.md)          | 5、6、14      | 托管会话自然过期、正式平台只读或配额限制、双物理设备原图联验。正式库升级暂停，见[交接记录](plans/desktop-sync-production-follow-up-20261204.md#305-验收对账)。                                                           |
| [009 命令服务和部署](stories/platform/MEDIA-US-009-workbench-service.md)         | 12–16、20–22  | 独立部署的真实安装、发版和回退记录；平台侧确认中央库里 `rx_team` 的使用情况，联合部署的安装、登录和回退记录。                                                                                                            |
| [209 管理端外壳与运营页](stories/account/MEDIA-US-209-admin-shell-operations.md) | 13、15、16    | Cloudflare 真实发版后的说明页；联合部署上组织外账号被拒、回退静态文件后旧页面照常。                                                                                                                                      |
| [210 成员、角色和登录](stories/account/MEDIA-US-210-admin-members-sign-in.md)    | 9、16–19、22  | 真实平台上的登录、会话隔离、撤权和令牌检查；1000 行读取降到 200 毫秒以内，现在要 1 秒以上，等协作包的下一个文件。                                                                                                        |
| [309 模板走分支和合并](stories/local-first/MEDIA-US-309-template-workbench.md)   | 23、25        | 真实部署发版前执行种子 SQL 或导入、灵感页没有空白期的记录；独立部署上改一条模板合并后看到新内容。                                                                                                                        |
| [310 能力目录和密钥](stories/local-first/MEDIA-US-310-capability-workbench.md)   | 3、19–21      | 用真实供应商密钥各调一次；联合部署上完成一次模型改动合并；两套部署都换用新管理端后，再删旧表、旧函数和旧代码。                                                                                                           |

## 合并状态

上游 [PR #154](https://github.com/aiao-io/rxdb/pull/154) 已关闭，未合入。产品实现随 [PR #269](https://github.com/aiao-io/rxdb/pull/269) 合入上游主线，后续修复见 [PR #275](https://github.com/aiao-io/rxdb/pull/275)。独立仓库由 `acf9944` 导入，[PR #13](https://github.com/aiao-io/aiao-media/pull/13) 已合入 `main`。核对每项 AC 和前置依赖后，将 006、007、102、108、109、206、207、208 记为 Done。106 的灵感库和一键套用已合入，首页快捷输入已实现，差真实输入法的验收，所以是 In Progress。此结论不包含任何未验的线上切换。

## 范围说明

- MEDIA-US-001 的 ✅ 只覆盖 Nx 工作区骨架。
- MEDIA-US-004：正式域名、四路由/WASM/CSP/旧 API 404、完整离线内容与官方 A→B→A 更新/回退已验，见[正式交付验收](plans/public-delivery-verification.md)；线上当前版本见[验收记录](verification-report.md#正式环境证据)。按请求 Key 的无状态代理由平台任务接口取代（D-19）。
- MEDIA-US-201/203/302：账号会话、工作区绑定、产品 RLS、原生复制、冲突/删除、后台与显式上报均为真实本地验证；D-06 不设 TTL/自动清理。平台账号与同步已按 D-16 正式启用（Web），两侧生产管理后台登录、积分发放与撤权已验，公众注册邮件仍待验收，见[平台发布记录](plans/platform-supabase-release-20261106.md)。供应商策略管理随 D-19 移除。
- MEDIA-US-204：本地分层验收（1,005 条 metadata 原生压力、50 张图片全应用 IO），不是 1,000 张原图的 UI 实测，见[实施清单](plans/library-search-tasks.md)。
