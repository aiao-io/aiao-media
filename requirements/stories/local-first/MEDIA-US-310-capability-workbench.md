---
id: MEDIA-US-310
product: aiao-media
title: 能力目录、供应商密钥和任务台账
status: In Progress
priority: High
epic: MEDIA-EPIC-005
created: 2026-12-22
updated: 2026-12-31
dependsOn: [MEDIA-US-309, MEDIA-US-209]
tags: [admin, models, capabilities, credentials, tasks, cleanup]
---

# 用户故事：能力目录、供应商密钥和任务台账

## 作为/我想要/以便

**作为** Aiao Media 管理员  
**我想要** 让模型和能力的改动经分支和合并上线，单独设置供应商密钥，并看到每个任务和扣费  
**以便** 一条填错的数据不会让整个模型目录不可用，用量查得到

旧媒体平台页上的症状：批量导入没有逐条校验，一条坏数据会让整个模型目录返回 503；「任务与用量」页没有新数据，因为新任务都走 `platform` 通道，用户端上报时恰好排除它。

## 范围边界

### In Scope

- `ProviderConnection`、`ImageModel`、`ImageModelOption`、`MediaCapability`、`CapabilityVoice` 五个实体和校验规则。
- 合并时发布到 `media_platform_configuration`，API 读到的格式不变。
- 供应商地址和 API Key 存私有表，由管理员在线设置和清除。地址只收 https 的公网域名，用默认端口；不收 IP、只有一段的主机名和 `localhost`、`local`、`internal` 结尾的域名。填写、保存和接口运行时用同一条规则（`isProviderBaseUrl`），数据库函数只会更严。规则收紧以前存下的不合格地址，由安装核对和启用演练列出是哪个连接；有公开条目在用它时合并被拒，不写进目录。
- 能力发布启用后，旧媒体平台页和批量 JSON 导入下线，旧的写入方式停写，并有回退。没启用的部署照旧用旧页面。
- 预占表记录能力类型、模型和结束时间；任务页按天、模型、类型汇总。
- 联合部署放行新函数。
- 清理阶段删除旧表、旧函数和旧代码。

### Out of Scope

- 提示词模板的发布（[MEDIA-US-309](MEDIA-US-309-template-workbench.md)）。
- 迁移独立部署和联合部署上已录过的模型和能力；备份后清空，重新录。
- Cloudflare 部署上的能力目录和密钥页。
- 支付订单和测试账本（[MEDIA-US-205](../account/MEDIA-US-205-platform-billing.md)）。

## 验收标准

| #   | 前置条件                                     | 操作                                                          | 预期结果                                                                                                     | 状态 |
| --- | -------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---- |
| 1   | 工作台只登记了提示词模板                     | 数据模式编号加一，先演练再登记其余五个实体                    | 登记前不能编辑新实体；登记后可以编辑，已有模板和公开目录不变                                                 | ✅   |
| 2   | 主干没有相应条目                             | 新建连接、图片模型和语音合成能力，设为公开并合并              | 密钥页提示缺密钥，用户端选不到这两项，其他条目照常                                                           | ✅   |
| 3   | 承接 AC 2                                    | 填写密钥后在用户端选它生成一次                                | 能选到并生成成功，扣一次费（真实调用供应商）                                                                 | ⚠️   |
| 4   | 有多个公开条目                               | 清除一个连接的密钥，再重新设置                                | 只有该连接的条目消失，其他不受影响；重新出现时标识不变，修订号增加                                           | ✅   |
| 5   | 公开的 Gemini 自定义模型和语音合成能力       | 分别删掉全部画幅组合、全部音色后合并                          | 合并被拒并指出记录和原因，目录不变                                                                           | ✅   |
| 6   | 公开图片模型将超过 20 个或能力超过 200 项    | 合并                                                          | 合并失败并说明超出的上限，目录不变                                                                           | ✅   |
| 7   | 图片模型缺 `protocol`，或官方预设查不到      | 提变更请求并尝试合并                                          | 页面列出问题，批准和合并被拒                                                                                 | ✅   |
| 8   | 已有可用目录                                 | 设置带空格或换行的密钥、非 HTTPS 地址、只改地址不给密钥       | 三种都当场报错，原密钥和目录不变                                                                             | ✅   |
| 9   | 一个连接已设密钥                             | 从主干删除并合并，再建同 `key` 的连接                         | 原密钥随连接删除，新连接显示未配置                                                                           | ✅   |
| 10  | 连接只在某人的分支上                         | 打开密钥页                                                    | 不列出；合并到主干后才能填密钥                                                                               | ✅   |
| 11  | 密钥已设置并用于发布                         | 检查接口返回、浏览器存储、变更请求、操作记录和日志            | 都没有密钥内容，浏览器只看到是否已配置；私有表不登记同步，浏览器角色和 `admin_collaboration` 读不到          | ✅   |
| 12  | 编辑者和合并者账号                           | 打开密钥页、直接调密钥函数                                    | 看不到密钥页，调用被拒                                                                                       | ✅   |
| 13  | 一次合并和一次改密钥同时发生                 | 并发执行                                                      | 目录同时包含合并的内容和新密钥，没有一方被旧数据覆盖                                                         | ✅   |
| 14  | 能力发布已启用                               | 打开旧媒体平台页；经旧函数和直接写表改平台配置                | 旧页面和批量导入已下线；普通登录角色和服务角色写入被拒；API 仍能读                                           | ✅   |
| 15  | 数据库副本上能力发布已启用                   | 还回能力部分的权限，把备份写回 `media_platform_configuration` | 模型和能力恢复到备份内容；提示词模板的合并发布不受影响                                                       | ✅   |
| 16  | 刚完成一次生成                               | 打开任务页                                                    | 看到该任务和扣费；按天、模型、类型汇总正确；服务端分页；没有通道筛选和应用上报的请求计数；用户端同步用例全过 | ✅   |
| 17  | 非管理员账号                                 | 直接调任务和用量函数                                          | 被拒                                                                                                         | ✅   |
| 18  | 任务数据源已更换                             | 运行需求门禁                                                  | 同一 PR 更新 MEDIA-US-205 第 5 条验收和 MEDIA-US-203 受影响的验收文字与证据；门禁通过                        | ✅   |
| 19  | 联合部署已上线工作台                         | 打开密钥页和任务页，完成一次模型改动合并                      | 新函数经入口可访问，授权符合角色，改动在用户端生效                                                           | ⚠️   |
| 20  | 独立部署和联合部署都已用新管理端，备份可恢复 | 执行删除迁移，分别升级旧库和新装                              | 计划列出的旧表、旧函数和 `media_sso_admin_*` 不存在，两种库结构一致；计划要求保留的表和数据还在              | ⬜   |
| 21  | 删除旧代码后                                 | 运行 API 打包、各测试目标和全部 CI                            | 全部通过；用户端同步用例全过；用户端路由、存储键、数据库和 OPFS 标识不变                                     | ⬜   |

验收证据：第 3 条只用假的供应商验过（真实的数据库、API 和积分，供应商是测试里的一个 HTTP 服务），真实调用要付费，等负责人确认；第 19 条用平台替身验过，经真实入口访问和用户端生效要在联合部署上验；第 20、21 条属于清理阶段，还没开始。其余各条由下面的自动用例覆盖。

| 验收标准              | 用例                                                                                                                                                                               | 复验命令                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| AC 1–15               | `apps/workbench/test/stack/capabilities.test.mjs`：一次性环境里的真实数据库、PostgREST、命令服务和 API 代码                                                                        | `pnpm nx run aiao-media-workbench:stack-test`                                       |
| AC 2、7、8、10–12、14 | `apps/web-e2e/src/workbench-capabilities.spec.mts`：在管理端里新建、合并、填密钥，在用户端看选不选得到；第 11 条还查浏览器存储和收到的接口返回                                     | `pnpm nx run aiao-media-e2e:workbench-e2e`                                          |
| AC 2–12、14、15       | `scripts/supabase/workbench-capabilities.test.mjs`、`workbench-capability-checks.test.mjs`：发布函数、密钥函数、启用和停用，结论与 `packages/domain` 一致                          | `pnpm nx run aiao-media-workbench:test`                                             |
| AC 16                 | `apps/web-e2e/src/product-local.spec.mts`「任务列表与用量按能力和模型对得上」；用户端同步用例                                                                                      | `product-e2e`、`sync-management-supabase-e2e`（`aiao-media-e2e`）                   |
| AC 16、17             | `scripts/supabase/build-production-supabase-bundle.test.mjs`：分页、筛选、按天汇总和非管理员被拒                                                                                   | `pnpm nx run aiao-media:production-bundle-test`                                     |
| AC 18                 | [MEDIA-US-205](../account/MEDIA-US-205-platform-billing.md) 第 5 条、[MEDIA-US-203](../account/MEDIA-US-203-business-admin.md) 的验收文字；需求门禁                                | `pnpm nx run aiao-media:requirements-check`                                         |
| AC 19                 | `apps/workbench/test/stack/joint.test.mjs`：设密钥、合并一个模型，API 用自己的数据库角色读得到；`deploy/self-sso-hosted/identity-paths.test.mjs`：入口放行的函数和代码里调用的一致 | `pnpm nx run aiao-media-workbench:stack-test`、`pnpm nx run aiao-media:script-test` |

## 交付阶段

阶段编号沿用[实施计划](../../plans/admin-workbench-20261222.md#6-阶段)。

| 阶段             | AC    | 做完能看到什么                   | 开工前需要 |
| ---------------- | ----- | -------------------------------- | ---------- |
| 5 能力目录和密钥 | 1–18  | 模型和能力走合并，密钥单独管理   | 阶段 4     |
| 6 上联合部署     | 19    | 联合部署上能管理模型、密钥和任务 | 阶段 4     |
| 7 清理           | 20–21 | 旧代码和旧表删干净               | 阶段 5、6  |

阶段 5 和 6 可以对调。AC 3 会真实调用供应商并扣费，执行前需要确认。

## 技术笔记

- 图片模型在数据库里现在没有任何校验，发布函数的规则对照 `validatePlatformModels` 和 `validateMediaCapabilityCatalog`。官方预设表从 `apps/api` 移到 `packages/api-contracts`。
- 密钥按连接的记录标识绑定，不按 `key`。发布时按连接取地址和密钥写进条目。
- 从主干删除连接并合并时，它的密钥一起删掉；之后恢复这个连接，要重新填密钥。
- 能力发布不随工作台安装自动启用：由部署命令 `enable-capabilities` 启用，先用 `--dry-run` 看启用前后各公开多少；`disable-capabilities` 写回启用前的配置。步骤见[工作台部署文档](../../../deploy/supabase/workbench.md)。
- 音视频能力另存一个固定标识，因为工作台记录标识是 UUIDv7，现有契约只收版本 1 到 5。
- 空列表按现有契约写：语音识别的语言列表写空数组，图片模型没填的列表整项省略。
- 删表新增一个迁移并进升级链，不改旧迁移；同时清掉同步登记、日志和策略，改 `media-sso.sql`、`identity-paths.mjs`、部署验收脚本和 web-e2e。
- 保留 `media_workspaces`、`media_sync_records`、`media_file_records`、积分三张表、安装向导和 `media_admin_audit`。
- 删除清单见[实施计划第 7 节](../../plans/admin-workbench-20261222.md#7-要删除的东西)，停写和回退见[附录 C](../../plans/admin-workbench-20261222.md#附录-c-停写和回退)。

## 实现文件

阶段 5 已实现；阶段 7 尚未开始。

| 阶段 | 位置                                                                               | 作用                                          |
| ---- | ---------------------------------------------------------------------------------- | --------------------------------------------- |
| 5    | `packages/domain/src/workbench/`                                                   | 五个实体、字段范围和检查规则                  |
| 5    | `packages/api-contracts`                                                           | 官方预设表、目录校验、地址和密钥的格式        |
| 5    | `infra/supabase/workbench/42-capability-checks.sql`、`44-publish-capabilities.sql` | 合并时检查和发布                              |
| 5    | `infra/supabase/workbench/46-credentials.sql`                                      | 设置、清除和列出密钥                          |
| 5    | `infra/supabase/workbench/65-capability-lifecycle.sql`                             | 启用、停用和备份                              |
| 5    | `infra/supabase/migrations/036-task-ledger.sql`、`037-provider-credentials.sql`    | 预占表字段、任务和用量函数；密钥表和备份表    |
| 5    | `apps/workbench/src/capabilities.ts`                                               | `enable-capabilities`、`disable-capabilities` |
| 5    | `apps/admin/src/app/entities/`、`credentials/`、`ops/tasks-page.ts`                | 实体表单、密钥页和任务页                      |
| 5    | `apps/api/src/relay-credits.ts`                                                    | 预占时写入能力类型和模型                      |
| 6    | `deploy/self-sso-hosted/`                                                          | 放行和授权新函数                              |
| 7    | `infra/supabase/migrations/`                                                       | 删除旧表和旧函数                              |
| 7    | `packages/domain`、`apps/api`                                                      | 删除旧配置实体、同步计划和旧同步接口          |

## References

- [D-22 管理端改用共享工作台](../../decisions.md#d-22管理端改用共享工作台)
- [实施计划](../../plans/admin-workbench-20261222.md)
- [需求约定](../../CONVENTIONS.md)
