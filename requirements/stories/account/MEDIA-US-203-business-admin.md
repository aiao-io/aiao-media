---
id: MEDIA-US-203
legacyId: aiao-media:US-203
product: aiao-media
title: 跨用户业务后台管理
status: Done
priority: High
epic: MEDIA-EPIC-003
created: 2026-10-24
updated: 2026-12-24
dependsOn: [MEDIA-US-201]
tags: [admin, users, templates, tasks, usage, supabase]
---

# 用户故事：跨用户业务后台管理

## 作为/我想要/以便

**作为** 平台管理员

**我想要** 在后台管理用户、模板，并查看平台任务与用量

**以便** 无需逐个进入用户浏览器，就能维护公开内容、识别故障并核对平台实际收到的数据

## 范围边界

### In Scope

- 独立 `apps/admin` 应用；普通用户/匿名不能进入受保护数据操作。隐藏入口不能代替服务端授权。
- 使用 Supabase Auth 身份和服务端维护的管理员授权；部署平台登录不自动赋予产品管理员权限。首名管理员由首次安装或可信运维命令授予，禁止自助提权。启用协作工作台后，管理员就是有「管理」权限的成员，在成员页增减，见 [MEDIA-US-210](MEDIA-US-210-admin-members-sign-in.md)。
- 用户列表/详情、账号状态、封禁与解除封禁，封禁和解禁都要填原因。自己和其他管理员不能停用，要先撤掉角色；最后一名有效管理员的角色撤不掉。全站平台维护不等于移除用户本机文件；账号物理删除暂不开放。
- 模板在协作工作台的分支里改，合并到主干即生效，见 [MEDIA-US-309](../local-first/MEDIA-US-309-template-workbench.md)；没启用工作台时后台不能改模板。普通用户只读公开的模板。本机草稿/历史任务快照不被后台更新覆盖。
- 平台积分余额与流水管理见 [MEDIA-US-206](MEDIA-US-206-credit-admin.md)，供应商策略管理随用户自配供应商按 D-19 移除。
- 任务按账号、能力、模型、时间与状态筛选，只列平台实际接到的生成任务；只存在用户本机的任务和旧的用户上报记录不在后台显示。
- 用量按日期、能力和模型汇总平台任务，已扣积分与冻结积分分开。没有记录能力或模型的任务写「未记录」，不用图片张数推算费用。
- 管理操作保留操作者、对象、前后版本、操作时间和结果，不记录 Key/token/敏感响应；并发修改使用 revision/CAS，失败不虚报成功。

### Out of Scope

- 收集或查看平台服务端凭据、本机原图、OPFS 标识和未授权上传的私有内容。
- 充值扣费、自动计费、自动重发/重跑付费生成、任意 SQL/脚本控制台。
- 将管理员界面用于绕过普通用户 RLS，或恢复已删除而未备份的本机文件。
- 移动端后台适配和账号物理删除。成员角色见 [MEDIA-US-210](MEDIA-US-210-admin-members-sign-in.md)。

## 交付阶段

| 阶段 | 交付                                           | 前置与边界                                            | AC      |
| ---- | ---------------------------------------------- | ----------------------------------------------------- | ------- |
| A    | 管理员授权、服务端边界、用户只读列表与审计基础 | 可先用真实本地 Supabase，独立于积分额度与同步冲突 TTL | 1、2、7 |
| B    | 用户封禁；模板见 MEDIA-US-309                  | 权限和并发控制已验；公共目录需验证实际生效            | 3、4、7 |
| C    | 平台任务与用量                                 | 只列平台实际接到的任务；本机任务不能凭空出现在后台    | 5、6、7 |

## 验收标准

| #   | 前置条件                                                       | 操作                                                           | 预期结果                                                                                                                                                             | 状态 |
| --- | -------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | 匿名、普通用户、管理员以外的成员、管理员及伪造 user_metadata   | 直达独立后台并调用管理 API                                     | 没有后台角色的账号进不了后台；编辑者、审核者等成员只能用工作台；用户、积分、任务和操作记录只有管理员能查看和操作；伪造角色/owner 不能越权，浏览器产物无 service role | ✅   |
| 2   | 存在 A/B 用户与管理员                                          | 管理员分页读取用户，普通用户请求同接口                         | 管理员得到允许的账号字段；普通用户被拒，任务/凭据不随用户列表泄露                                                                                                    | ✅   |
| 3   | 管理员或普通账号                                               | 封禁、解禁；停用自己或另一名管理员；撤掉最后一名管理员的角色   | 普通账号的封禁和解禁要填原因，立即生效并写进操作记录；自己和其他管理员不能停用，要先撤掉角色；最后有效管理员的角色撤不掉；本机数据不清空                             | ✅   |
| 4   | 工作台分支里的模板修改、缺必填内容，或两人改同一条的同一个字段 | 合并、改回内部，并读取旧草稿                                   | 缺必填内容的公开模板合并不了；普通用户只读到主干上的公开模板，合并即生效；历史草稿/任务不被覆盖；冲突要选定保留哪一边才能合并                                        | ✅   |
| 5   | A 有平台生成任务，B 只有本机任务                               | 管理员按时间、能力、模型、状态和账号筛选，A/B 越权请求对方记录 | 只列平台实际接到的任务；普通用户读不到别人的记录；B 的本机任务不出现在后台，也不伪造                                                                                 | ✅   |
| 6   | 有平台任务，其中升级前的没有记录能力和模型                     | 按日期、能力和模型汇总用量                                     | 任务数、已扣积分与积分流水一致，冻结积分单列；缺少的能力和模型写「未记录」；不由张数推断费用，不触发模型调用                                                         | ✅   |
| 7   | 角色撤销、并发写入、网络错误或在途请求                         | 继续操作并读取审计                                             | 服务端拒绝失效角色；revision 冲突不覆盖，操作可追溯；日志/错误无凭据                                                                                                 | ✅   |

## 技术笔记

用户、积分、任务和操作记录页直接调用数据库函数 `media_console_*`，操作者只认当前登录身份，管理员资格每次都查。任务与用量读平台积分的预占记录。模板走协作工作台（[D-22](../../decisions.md#d-22管理端改用共享工作台)）；平台积分管理见 [MEDIA-US-206](MEDIA-US-206-credit-admin.md)。以上 AC 的 ✅ 表示测试库、真实本地服务与浏览器验证通过；正式服务配置、生产发布与平台生图兼容性单独验收。联合部署用同一组函数，只看得到本组织的账号。

2026-10-25 按用户结项指令记为 Done，口径见 [D-11](../../decisions.md)；当时的后台有自己的模板草稿页和用户上报的任务，证据见[本地产品交付验收](../../plans/local-delivery-verification.md)。供应商策略管理按 [D-19](../../decisions.md#d-19登录用户经平台积分生图移除用户自配供应商) 随用户自配供应商移除。

## 当前实现证据

数据库用例有两组：打包测试 `pnpm nx run aiao-media:production-bundle-test`，工作台测试 `pnpm nx run aiao-media-workbench:test`。两组和后台单元测试 `pnpm nx run aiao-media-admin:test` 都在 [2026-12-24 的 CI](https://github.com/aiao-io/aiao-media/actions/runs/51474819177) 里通过。

- **AC1**。打包测试「匿名、服务端密钥和普通账号都被拒绝，什么也没写进去」；工作台测试「是不是管理员只看有没有「管理」：自定义的一组带着它，后台角色、旧管理员表和运营函数都认」；单元测试「没有后台角色的账号哪一页都进不去」；浏览器「209 AC9：编辑者看不到运营菜单，直接打开地址也看不到数据」。伪造的 user_metadata 由 [product-api.test.mjs](../../../apps/api/scripts/product-api.test.mjs)「管理员 API 在服务端确认用户和实时角色前不调用管理接口」验证，产物由 `pnpm nx run aiao-media-admin:bundle-security` 扫描。
- **AC2**。打包测试「按邮箱或账号标识查找并分页，返回页面需要的全部字段」。
- **AC3**。打包测试「不能停用自己或别的管理员，先收回授权才行；不存在的账号不能操作」「停用和启用只改媒体访问，不改登录限制；同一请求重放只生效一次」「停用原因写进操作记录，不混进账号；重放时原因不同就报冲突」；工作台测试「其他管理员都登录不了时，不能撤掉、降级最后一名，他自己也不能退出」；没启用工作台时见 [last-admin-contract.test.mjs](../../../scripts/product/last-admin-contract.test.mjs)；单元测试「停用要填原因并确认，成功后说明账号仍可登录」。
- **AC4**。工作台测试「没填完的内部模板能合并；公开的缺一项就失败，报错说清是哪一条、不带提示词」「启用之后，旧函数和直接写表都改不了公开模板；没启用时照常」；浏览器「309 AC5：改回内部并合并就撤下，再改成公开又上架」「309 AC17：两个人改同一条的同一个字段，后合并的要选留哪一边」「309 AC22：用 coffee 建的旧草稿，模板撤下之后仍能打开和生成，本机存储只多出目录这一项」。
- **AC5**。打包测试「任务列表和用量汇总：筛选、翻页、按时区分天，合计与积分流水一致，不带任何摘要」；单元测试「按能力、模型、状态和账号筛选」。列表函数 `media_console_tasks` 只读积分预占表（[036 迁移](../../../infra/supabase/migrations/036-task-ledger.sql)），写入这张表的预占函数只有服务端能调（[credits-contract.test.mjs](../../../scripts/product/credits-contract.test.mjs)「预占和放弃只有服务端能调，登录账号和匿名都不行」），所以本机任务不会出现。
- **AC6**。打包测试「夏令时切换的那两天按当地日历归天，合计等于积分流水」；单元测试「用量按天、能力类型和模型列出，冻结积分单列，不加进已扣积分」；[product-local.spec.mts](../../../apps/web-e2e/src/product-local.spec.mts)「后台直连与兼容：任务列表与用量按能力和模型对得上，升级前的任务显示未记录」。
- **AC7**。打包测试「撤销管理员后立即失去全部运营入口，身份还在，角色变空」；工作台测试「撤掉角色以后，读工作台、团队频道、改成员和调积分都被拒」；单元测试「版本冲突时重新读取账号，请操作者核对后再提交」。

209、309 开头的浏览器用例在 [workbench-shell.spec.mts](../../../apps/web-e2e/src/workbench-shell.spec.mts)、[workbench-templates.spec.mts](../../../apps/web-e2e/src/workbench-templates.spec.mts) 和 [workbench-user.spec.mts](../../../apps/web-e2e/src/workbench-user.spec.mts)，命令是 `pnpm nx run aiao-media-e2e:workbench-e2e`；2026-12-24 在本机运行时，这里引用的几条通过。`product-local.spec.mts` 的命令是 `pnpm nx run aiao-media-e2e:product-e2e`，在 [2026-12-23 的 CI](https://github.com/aiao-io/aiao-media/actions/runs/51464538975) 里通过。

## 实现文件

- [用户页](../../../apps/admin/src/app/ops/users-page.ts)、[任务与用量页](../../../apps/admin/src/app/ops/tasks-page.ts)、[操作记录页](../../../apps/admin/src/app/ops/operations-page.ts)、[数据库函数的调用](../../../apps/admin/src/app/product-client-console.ts)、[用户端接口的服务端授权](../../../apps/api/src/product-http.ts)
- 运营函数：[032](../../../infra/supabase/migrations/032-console-functions.sql)、[035](../../../infra/supabase/migrations/035-console-operations.sql)、[036](../../../infra/supabase/migrations/036-task-ledger.sql)；工作台：[034](../../../infra/supabase/migrations/034-workbench-foundation.sql)、[workbench](../../../infra/supabase/workbench)
- 只供旧入口兼容：[管理 API](../../../apps/api/src/admin-api.ts)、[模板与运行策略](../../../apps/api/src/product-content.ts)、[任务筛选与用量](../../../apps/api/src/product-reports.ts)
- [后台授权与审计](../../../infra/supabase/migrations/004-admin-foundation.sql)、[内容与上报](../../../infra/supabase/migrations/005-product-content.sql)、[可信运维授权](../../../scripts/supabase/admin-membership.mjs)

## References

- [后台实施计划](../../plans/business-admin.md)
- [账号与工作区绑定](../../plans/account-workspace-binding.md)
- [决策与执行条件](../../decisions.md)
