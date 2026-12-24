---
id: MEDIA-US-309
product: aiao-media
title: 提示词模板走分支和合并
status: In Progress
priority: High
epic: MEDIA-EPIC-005
created: 2026-12-22
updated: 2026-12-24
dependsOn: [MEDIA-US-009, MEDIA-US-209]
tags: [admin, prompts, workbench, review, web]
capabilities:
  - ref: rx:US-322
    integration: pending
---

# 用户故事：提示词模板走分支和合并

## 作为/我想要/以便

**作为** 管理端的编辑者和合并者  
**我想要** 在同一份提示词模板上修改、审核和上线  
**以便** 改了什么看得到，合并后访客立即看到，不要的模板撤得下来

换用工作台之前的症状：

- 每个管理员各有一份草稿，互相看不见，也没有审核。
- 用户端内置 12 条模板，后台看不到也撤不下来：它们打包在产物里，线上目录缺哪条就补哪条。
- 「供应商策略」改了不生效。
- 发布过的模板删不掉，别人发布的模板会出现在自己的草稿里（推断，依据 `admin-config-model.ts` 的旧草稿导入）。

## 范围边界

### In Scope

- `PromptTemplate` 实体、字段检查规则和数据模式清单，清单检查进 CI。
- 合并主干后在同一个事务里更新公开目录；合并前和合并时各校验一次。
- 旧写入方式停写，并有回退。
- 首批 11 条模板导入工作台，`coffee` 删除；没有工作台的部署用同一份清单生成的种子 SQL 写入。
- 用户端只认线上目录，在本机保存上次加载的一份。
- 删掉旧的配置提交代码、供应商策略页和运行时读取，同步更新受影响的需求文档。

### Out of Scope

- 图片模型和音视频能力（[MEDIA-US-310](MEDIA-US-310-capability-workbench.md)）。
- 旧配置表和旧函数的删除，归 [MEDIA-US-310](MEDIA-US-310-capability-workbench.md) 的清理阶段。
- 带参数的模板、带封面的模板画廊。候选后续工作，不参与本故事关闭。
- 只撤销某一次提交；上传封面图片，封面只能选随产物发布的静态图片。
- 没有工作台的部署上改模板，例如 Cloudflare；那边只在发版前执行一次种子 SQL。

## 验收标准

| #   | 前置条件                                   | 操作                                                                   | 预期结果                                                                                                                            | 状态 |
| --- | ------------------------------------------ | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | 本地工作台，主干保护为「需要审核」         | 经命令接口：编辑者改模板、推送、提变更请求，审核者批准，合并           | `/api/templates` 合并前不变，合并后立即变化                                                                                         | ✅   |
| 2   | 一条公开模板缺少必填内容                   | 提变更请求，再尝试批准和合并                                           | 能提交并列出问题；批准和合并被拒；公开目录不变                                                                                      | ✅   |
| 3   | 一条内部模板没填完                         | 合并                                                                   | 标识格式、长度和枚举合法时合并成功，不进公开目录；这几项不合法时被拒                                                                | ✅   |
| 4   | 两条公开模板                               | 在一次合并里互换 `key`                                                 | 公开目录里两条内容和标识对应正确，没有丢条目                                                                                        | ✅   |
| 5   | 一条公开模板                               | 改成内部合并，再改回公开合并                                           | 先从目录消失，再出现时 `revision` 接着增加；内容没变的条目 `revision` 和 `updatedAt` 不变                                           | ✅   |
| 6   | 主干将出现重复 `key` 或超过 200 条公开模板 | 合并                                                                   | 合并失败并指出哪条记录、什么原因；主干和公开目录都不变                                                                              | ✅   |
| 7   | 模板带多行标签、布尔值和空字段             | 合并后读公开目录                                                       | 标签按行拆成数组，布尔值为真正的布尔类型，参考模型和推荐位空着时为 null，用途和风格补默认值，可见性和备注不公开                     | ✅   |
| 8   | 同一批合格和不合格样例                     | 分别跑数据库发布函数和 `api-contracts` 校验函数                        | 两边对每个样例结论一致                                                                                                              | ✅   |
| 9   | 库里已有公开目录，工作台未初始化           | 安装工作台                                                             | 公开目录不被清空；模型和能力配置不变                                                                                                | ✅   |
| 10  | 公开目录和主干不一致                       | 重跑安装                                                               | 公开目录和主干一致                                                                                                                  | ✅   |
| 11  | 工作台已启用发布                           | 登录用户和 API 用的服务角色经旧函数和直接写表改公开模板                | 全部被拒；合并发布照常                                                                                                              | ✅   |
| 12  | 数据库副本上工作台已发布过内容             | 执行回退 SQL，用旧页面撤下一条工作台新建的模板并整批提交               | 旧页面能撤下它；已改成内部的模板不会重新公开                                                                                        | ✅   |
| 13  | 实体声明或数据模式清单写错                 | 提交改动跑 CI                                                          | CI 失败并指出问题                                                                                                                   | ✅   |
| 14  | 主干保护为「无需审核」的新工作台           | 导入打包模板                                                           | 经推送和合并导入 11 条，标识、标题、正文、署名原样，封面仍指向随产物发布的图片；没有 `coffee`                                       | ✅   |
| 15  | 本地有编辑者和管理员账号                   | 编辑者改模板、推送、送审，管理员批准并合并                             | 灵感页看到新内容                                                                                                                    | ✅   |
| 16  | 主干保护改成「无需审核」                   | 管理员依次保存、推送、合并到主干、确认；另一次只做到推送               | 走完四步后访客立即看到；只推送时公开目录不变                                                                                        | ✅   |
| 17  | 两人改同一模板的同一字段                   | 先后推送并合并                                                         | 出现冲突，能选择保留哪一边，结果和选择一致                                                                                          | ✅   |
| 18  | 一次已合并的修改                           | 在历史页对这次修改之前的版本点「恢复到此版本」，推送生成的分支，再合并 | 合并前访客内容不变；合并后和那个版本一致                                                                                            | ✅   |
| 19  | 已导入的模板                               | 把一条改成内部并合并，再把全部改成内部并合并                           | 灵感页先少这一条，最后是空页面，不出现打包内容                                                                                      | ✅   |
| 20  | 用户端联网打开过一次                       | 断网或让目录接口出错后打开灵感页                                       | 显示上次加载的模板，并说明是上次加载的内容                                                                                          | ✅   |
| 21  | 全新浏览器                                 | 第一次打开就断网                                                       | 灵感页提示联网后再试，其他页面照常                                                                                                  | ✅   |
| 22  | 本机有用 `coffee` 建的旧草稿和其他历史数据 | 升级用户端后打开草稿并生成                                             | 草稿能打开和生成，只是不显示来源；路由、已有存储键、数据库和 OPFS 标识不变，只新增一个存储键                                        | ✅   |
| 23  | 一套部署准备发布新用户端                   | 启用工作台的部署由初始化导入，没有工作台的部署先执行种子 SQL，再发版   | 发版后灵感页有这 11 条，中间没有空白期；种子 SQL 和导入用同一份清单                                                                 | ⬜   |
| 24  | 删除旧配置代码的改动                       | 检查代码和页面，运行需求门禁                                           | 供应商策略页打不开、运行时不再读策略；MEDIA-US-306/307/308 同一 PR 退出范围且编号不复用，106 的模板验收文字和证据同步更新；门禁通过 | ✅   |
| 25  | 独立测试环境已上工作台                     | 改一条模板并合并，刷新灵感页                                           | 看到新内容                                                                                                                          | ⬜   |

验收证据：第 23、25 条要在真实部署上做，还没有记录；其余各条由下面的自动用例覆盖，用例名以 AC 编号开头。

| 验收标准          | 用例                                                                                                                                        | 复验命令                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| AC 1–8、10–12、14 | `apps/workbench/test/stack/templates.mjs`、`install.mjs`、`lifecycle.mjs`：一次性环境里的真实数据库、PostgREST 和命令服务                   | `pnpm nx run aiao-media-workbench:stack-test`                                                              |
| AC 2–9、11、12    | `scripts/supabase/workbench-publish.test.mjs`、`workbench-install.test.mjs`：发布函数、停写和回退                                           | `pnpm nx run aiao-media-workbench:test`                                                                    |
| AC 13             | `scripts/schema-manifest.spec.mjs`，以及 `domain:test` 依赖的清单门禁                                                                       | `pnpm nx run @aiao-media/product:test`、`pnpm nx run domain:test`                                          |
| AC 1–6、14、16–18 | `apps/web-e2e/src/workbench-templates.spec.mts`：在管理端里操作，核对访客看到的目录                                                         | `pnpm nx run aiao-media-e2e:workbench-e2e`                                                                 |
| AC 15、19–22      | `apps/web-e2e/src/workbench-user.spec.mts`：合并之后打开灵感页                                                                              | `pnpm nx run aiao-media-e2e:workbench-e2e`                                                                 |
| AC 19–22          | `apps/web-e2e/src/local-first.spec.ts`：目录由测试夹具提供，含断网                                                                          | `pnpm nx run aiao-media-e2e:local-first-e2e`                                                               |
| AC 22             | `apps/web-e2e/src/upgrade.spec.ts`：旧构建建的 `coffee` 草稿换成新构建后打开和生成，核对库名、文件和存储键                                  | `pnpm nx run aiao-media-e2e:upgrade-e2e`，要用 `AIAO_MEDIA_BASELINE` 指定旧构建，不在 CI 里                |
| AC 23（顺序以外） | `scripts/supabase/build-template-seed.test.mjs`、`scripts/release/check-local-first-release.test.mjs`：种子和导入同一份清单，缺种子不能发布 | `pnpm nx run aiao-media:script-test`                                                                       |
| AC 24             | `apps/admin/src/app/app.routes.spec.ts`、`apps/api/src/product-content.test.ts`；需求门禁                                                   | `pnpm nx run-many -t test -p aiao-media-admin aiao-media-api`、`pnpm nx run aiao-media:requirements-check` |

## 交付阶段

阶段编号沿用[实施计划](../../plans/admin-workbench-20261222.md#6-阶段)。

| 阶段             | AC    | 做完能看到什么                     | 开工前需要 |
| ---------------- | ----- | ---------------------------------- | ---------- |
| 2 工作台后端     | 1–13  | 用命令走通改、推送、审核、合并发布 | 阶段 1     |
| 3 管理端换壳     | 14–24 | 本地管理端改模板，灵感页看到新内容 | 阶段 2     |
| 4 上独立测试环境 | 25    | 测试环境能改模板                   | 阶段 3     |

## 技术笔记

- 字段和公开目录的对应关系见[实施计划 5.7](../../plans/admin-workbench-20261222.md#57-内容怎么建模)；实体、对应关系和单条检查规则放 `packages/domain`，管理端和命令服务共用。
- 发布函数由 `rx_team.trunk_commits` 的插入后触发器调用（`mainline_seq` 非空），做整体比对，不逐行处理；先拿和现有平台配置写入同一把锁，再读数据。
- 公开模板用现有的 `validatePublishedTemplate` 完整校验。
- 发布时暂时也写旧草稿表，因为 `media_public_content` 有外键指向它，回退后旧页面靠它列出和撤下模板。
- 停写和回退的权限清单见[附录 C](../../plans/admin-workbench-20261222.md#附录-c-停写和回退)。
- 导入要在主干保护还是「无需审核」时做。
- 依赖打包模板的用户端浏览器用例改由测试夹具提供线上目录。

## 实现文件

| 阶段 | 位置                                                              | 作用                                   |
| ---- | ----------------------------------------------------------------- | -------------------------------------- |
| 2    | `packages/domain/src/workbench/`                                  | 实体、对应关系和检查规则               |
| 2    | `schema/collaboration-schema.json`、`scripts/schema-manifest.mjs` | 数据模式清单和门禁                     |
| 2    | `infra/supabase/workbench/`                                       | 发布函数、停写、断言和回退 SQL         |
| 2    | `infra/supabase/migrations/034-workbench-foundation.sql`          | `media_private.publish_instances`      |
| 2    | `packages/api-contracts/src/starter-templates.ts`                 | 首批模板，导入和种子 SQL 用同一份      |
| 2    | `apps/workbench/src/import-templates.ts`                          | 导入子命令                             |
| 2    | `scripts/supabase/build-template-seed.mjs`                        | 生成种子 SQL                           |
| 3    | `apps/admin/src/app/entities/`                                    | 模板实体页                             |
| 3    | `apps/web/src/app/template-catalog.ts`、`local-image-mvp.ts`      | 只读线上目录，本机保存上次一份         |
| 3    | `apps/api/src/product-content.ts`                                 | 公开目录的读取；旧的策略写入说明已停用 |

## References

- [D-22 管理端改用共享工作台](../../decisions.md#d-22管理端改用共享工作台)
- [实施计划](../../plans/admin-workbench-20261222.md)
- [MEDIA-US-106 图片提示词灵感库](../generation/MEDIA-US-106-prompt-gallery.md)
- [需求约定](../../CONVENTIONS.md)
