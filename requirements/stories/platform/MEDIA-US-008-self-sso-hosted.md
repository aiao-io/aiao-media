---
id: MEDIA-US-008
product: aiao-media
title: 平台统一登录的自托管子应用
status: In Progress
priority: High
epic: MEDIA-EPIC-001
created: 2026-12-21
updated: 2026-12-31
dependsOn: [MEDIA-US-006, MEDIA-US-007]
tags: [deployment, self-hosted, sso]
---

# 平台统一登录的自托管子应用

## 作为/我想要/以便

**作为** 部署维护者  
**我想要** 让 Media 接入平台的统一身份、应用注册和权限  
**以便** 不在 Media 内维护第二套账号服务，并保留旧发布的回退边界

## 范围边界

### In Scope

- 独立维护 `self-sso-hosted`。公开来源、SSH 目标、路径和端口由环境提供，两处回调均精确登记。
- Web 与 Admin 使用平台 SDK；Admin 会话单独存一份到本机，不和 Web 共用，两端各自退出；新部署不接受旧密码、独立安装或旧后台令牌。
- 产品 API 和直连数据策略只接受当前应用 OAuth 会话。后台特权限于 Media，不持有中央项目级密钥。
- 用户端去统一登录再回来，不管登录有没有成功，都回到原来的页面，媒体页里没提交的文字还在；换了个人登录，或者自己退出了，就不再显示。存不下来的内容（选好的参考图、上传的音频、没有保存成功的草稿）在离开前先问。
- 从密码登录换过来时，旧平台账号留在本机的副本可以接入，也可以导出，规则见[工作区接管](../../../deploy/self-sso-hosted/workspace-adoption.md)。
- 平台撤销会话以后，用户端说明要重新登录；晚到的旧核对不影响刚换好的新会话。
- 停用账号、撤销会话、停用应用或撤销角色以后，打开着的页面断开实时连接并停止重连。Web 在下一次请求、同步或续期因为没有权限被拒时断开，页面看得见但没有操作时每分钟核对一次；Admin 工作台等定时核对，最晚 10 秒，运营页的请求被拒不会立刻断开。恢复权限以后，Web 重新核对通过就连上，Admin 要刷新页面。断网和服务暂时不可用不断开，本机数据保留，离线编辑照旧。
- 演练账号 UUID、工作区、积分、原图和任务恢复；发布、回滚不能产生双写。
- 部署环境给了 ICP 备案号时，用户端每一页的左侧登录按钮下面都显示，点开是工信部备案网站，不登录也能看到；没给就不显示。本机开发从 `.env.local` 读，不用装联合部署就能看到。备案号和域名只放在部署环境和本机，不写进这个公开仓库。
- 在 `main` 上打版本号 tag `v1.2.3` 就发布到正式环境，别的环境写 `self-hosted/<环境>/v1.2.3`；没有合进 `main`、检查没通过、版本号和别的提交重复的都拒绝。由 GitHub 或本机部署；换版本时用户端和后台不中断，正在进行的生成任务做完才停旧版本。服务器端的程序由平台仓库负责。

### Out of Scope

- 以预发包覆盖现有生产模式、改变已有浏览器来源或变更海外发布。
- 协作工作台的安装和启用，归 [MEDIA-US-009](MEDIA-US-009-workbench-service.md)；后台页面归 [MEDIA-US-209](../account/MEDIA-US-209-admin-shell-operations.md)。
- 按相同邮箱自动合并两个身份源的用户，或把旧管理员提升为平台管理员。

## 验收标准

| #   | 前置条件                           | 操作                                     | 预期结果                                                                                                                                                                                                                           | 状态 |
| --- | ---------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | 同一份预发包和两套配置             | 走 Web 与 Admin 登录回调                 | 两套精确回调可用，授权码从地址栏移除，不展示密码入口                                                                                                                                                                               | ✅   |
| 2   | 普通平台成员及独立预发 API         | 进入 Admin、请求旧安装 POST 和旧后台登录 | Admin 拒绝普通成员；预发不创建账号、不接收旧凭据                                                                                                                                                                                   | ✅   |
| 3   | 真实身份网关和隔离产品库           | 访问受保护 API、同步、原图及 Realtime    | 拒绝中央会话、其他应用、跨用户及撤权访问；子应用无中央 `service_role`                                                                                                                                                              | ⚠️   |
| 4   | 可恢复的现网数据副本               | 演练切换、写入并回滚                     | UUID、工作区、原图、积分及任务保留，回滚不丢写入                                                                                                                                                                                   | ⬜   |
| 5   | 已部署的自托管环境                 | 打 tag 发布新版本，期间持续访问          | 请求没有失败；新版本起不来时线上仍是原来的版本；能一条命令退回                                                                                                                                                                     | ⚠️   |
| 6   | 打开着同步中的 Web 或 Admin 工作台 | 停用账号、撤销会话、停用应用、撤销角色   | Web 在下一次请求、同步或续期被拒时断开实时连接，页面看得见但没有操作时最晚 1 分钟，Admin 工作台最晚 10 秒，都不自己重连；断网、5xx、单个资源的 403 不断开；恢复后 Web 重新核对就能重连，没推完的改动照样推上去，Admin 刷新页面重连 | ⚠️   |
| 7   | 部署环境配了 ICP 备案号            | 不登录，打开用户端的首页、图片页和配音页 | 登录按钮下面显示备案号并链接到工信部备案网站，不用滚动就看得到，不占右侧内容区；手机上在顶栏的登录按钮下面，不压着导航；没配的部署不显示；写错的号码在启动时被拒绝                                                                 | ⚠️   |

## 技术笔记

验收 1–2 已在浏览器和一次性夹具中通过，见 [sso-preview.spec.ts](../../../apps/web-e2e/src/sso-preview.spec.ts) 和 [node-server.test.ts](../../../apps/api/test/node-server.test.ts)「SSO 预发只公开动态身份配置，不初始化旧账号服务或处理旧业务请求」；[2026-12-24 的 CI](https://github.com/aiao-io/aiao-media/actions/runs/51474819177) 里两组都通过。验收 3 已在真实 GoTrue、PostgreSQL、PostgREST、Storage 和 Realtime 的隔离产品库验证，包括 Media Node API 与无表权限的账本角色；尚未在目标环境经过实际入口和网关复验。授权 SQL `media-sso.sql` 在 2026-12-23 有改动，改后只在 PGlite 的平台替身上复验（打包测试「联合部署的 SQL 装在当前版本上：账号之间照样隔离」「联合部署的后台函数：平台管理员都能用，只看得到、也只动得了本组织有媒体权限的账号」「联合部署的运营函数与独立部署同一套参数和形状，只看得到本组织的 Media 成员」），还要在真实服务上重跑一次。验收 4 已在一次性 Docker 栈验证迁移重放、错绑回滚、PostgreSQL 备份恢复、原图卷字节对账，以及第二个 OAuth 会话凭原设备令牌读取冷恢复的任务夹具。正式数据副本、真实浏览器双设备续接和写入后回迁尚未验收。

登录往返、旧副本的接入与导出在 [sso-preview.spec.ts](../../../apps/web-e2e/src/sso-preview.spec.ts) 里用真浏览器走完：「在配音页去统一登录，回来还是配音页，写了一半的文字还在；刷新以后不会再冒出来」「在旧平台首次启用同步没做完，换平台以后那份草稿可以导出，也可以再接入，内容还在」。同步过的副本、后台询问和各种失败由 [local-image-mvp.sso.spec.ts](../../../apps/web/src/app/local-image-mvp.sso.spec.ts) 覆盖，账号服务和本机数据库是替身；导出的文件能读回由 [previous-copy.browser.test.ts](../../../apps/web/src/app/previous-copy.browser.test.ts) 用真实文件后端核对。真的平台账号和真的旧数据还没有试过。

验收 5：换 API 之前先等在途任务做完，期间查询照常、新任务返回 429，见 [node-runtime.test.ts](../../../apps/api/test/node-runtime.test.ts)「退出前等在途任务做完」和 [node-server.test.ts](../../../apps/api/test/node-server.test.ts)「优雅退出等待长轮询后才关闭数据库」；tag 和版本号的规则见 [release.test.mjs](../../../deploy/self-sso-hosted/release/release.test.mjs)。整个过程在平台仓库的演练服务器上走过（`MEDIA_PACKAGE=<发布包> node deploy/self-hosted/rehearsal/rehearsal.mjs`）。2026-12-26 在真实服务器上装好并升级过一次，升级期间持续发请求，失败 0 个，升级后真实登录、换票、积分、原图、Realtime 和续期通过；那次 API 没有变化、没有重启，所以真实服务器上还差一次 API 换版本和一次回滚。

验收 7：页面由 [sso-preview.spec.ts](../../../apps/web-e2e/src/sso-preview.spec.ts)「部署环境给了备案号，没登录也能在登录按钮下面看到，点开是工信部网站；没给就不显示」用真浏览器核对，格式见 [icp-filing.spec.ts](../../../packages/api-contracts/src/icp-filing.spec.ts)，读不到配置时照上次的显示见 [installation.spec.ts](../../../apps/web/src/app/installation.spec.ts)，本机配置见 [prepare-dev.test.mjs](../../../scripts/dev/prepare-dev.test.mjs)。2026-12-31 在本机开发环境里看过。目标环境还没有配置和核对。

## 撤权以后断开实时连接

实时服务只在加入频道时核对权限，撤权以后已经连着的频道还能收到通知，最长到令牌到期（1 小时）。所以由页面自己断开。Media 里只有两处实时连接：

| 页面         | 连接                                                               | 什么时候断开                                                                                                                                                                 |
| ------------ | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web          | 图库与草稿同步的变更频道（`ProductSyncStore`，只在启用同步后建立） | 取授权或续期后的核对被平台或 Media 拒绝；带账号令牌的请求被拒，再核对一次账号仍被拒绝；同步开头、同步没成时和每分钟问一次 `media_sync_capabilities`，答 401 或 403；会话结束 |
| Admin 工作台 | 团队频道（`@aiao/rx-collaboration` 包里建立）                      | 包自己处理：进入工作台以后每 10 秒核对一次修订号，读不到工作台就离开频道、不重连；会话结束也离开。运营页的请求被拒时不会立刻断开，最晚到下一次核对（10 秒）                  |

- 联合部署里，Web 每次取授权除了平台权限，还问一次 `media_sso_member_authorized`，Media 账号停用才能被发现。
- 取到授权以后，请求才被拒（401、403，或存储服务用 400 答的没有权限）时，再取一次授权，再问一次 `media_sync_capabilities`：账号不能用就断开，只是这一项不能用就留着连接。这个判断只有一处，带账号令牌的请求都从 [`ProductClient.send`](../../../apps/web/src/app/product-client.ts) 发：积分、配额、导出和删除远端数据、工作区；启用同步前的两个检查；图片的上传、取回和删除；生图、配音、转写、音乐和视频任务从提交到清理；转写音频的上传和清理。查配额（`media_sync_status`）是例外：账号停用以后它答的是 0，不算被拒，不会断开。
- 不从那里发的只有两种：核对账号的请求（账号服务和平台权限），被拒就是结论；同步副本自己的请求，由同步那一轮判断。模型、模板、能力目录和安装状态不带账号令牌。
- 同步一轮也要发好几个请求，途中没成就再问一次 `media_sync_capabilities`：账号不能用就断开，账号还能用照原来的原因报。
- 推送途中被停用时，服务端逐条拒绝，远端的行也一行都读不到。同步包会把读不到当作远端没有，去掉本机的行，恢复以后修订号就对不上，再也推不上去。所以读不到时先问账号还能不能用（[`ProductRemote`](../../../apps/web/src/local-data/product-sync-store.ts)）：不能用就断开，这次的回执不记，改动留在本机，恢复以后原样重推。
- 断网、超时、5xx 只算一时失败，单条记录的 403 不改变账号的核对结果，都不断开。切回页面或续期以后重新核对时没连上也一样：照样算已登录，每 15 秒再核对一次。上次核对通过的令牌到期了还没核对成，才算没有登录、断开；之后令牌续期成功、窗口重新获得焦点或网络恢复时再核对。
- 断开只关掉同步副本，本机工作区、草稿和作品不动。
- 恢复权限以后，Web 页面在窗口重新获得焦点或网络恢复时重新核对，通过后接着同步；只有 Media 同步被拒时，下一次点同步重新打开。
- 恢复权限以后，Admin 工作台不会马上回来：离开以后包不再定时核对，工作台清单只在重新确认身份时重读。刷新页面就能重新进入。
- 独立部署没有平台核对，账号服务也照样认停用的账号，靠 `media_sync_capabilities` 发现；账号被删除由账号服务发现。

页面一直没有请求时，Web 在同步开着、页面看得见的时候每分钟问一次 `media_sync_capabilities`，每个页面每分钟多一个请求。它在联合部署里把会话、应用、角色和 Media 账号都核对了；在独立部署里只看 Media 账号，会话被撤销或账号被删除要等下一次请求或续期才发现。页面在后台时不问，最晚到令牌到期（1 小时）断开；回到前台时登录库会重新核对，联合部署当时就能发现，独立部署最晚再过一分钟。Admin 工作台本来就每 10 秒核对一次；页面在后台时浏览器会放慢计时，回到前台马上核对。

连接自己断过（例如换了网络）时，同步副本会重新加入频道。这时已经没有权限的，实时服务不让加入，页面收不到通知，但副本每隔最多 5 秒会再试，到下一次请求被拒或每分钟的核对才停下。同步包没有把这种拒绝告诉页面，要马上停下需要它提供；这一点只按包的代码核对过。

Admin 要做到运营页被拒时立刻断开，需要协作包给外壳一个「现在重新核对访问权限」的接口，并且工作台还没建立时调它不会新建连接。现在没有这个接口。

验收 6：Web 的判断、断开和重新打开由单元测试覆盖。整个页面见 [local-image-mvp.sso.spec.ts](../../../apps/web/src/app/local-image-mvp.sso.spec.ts)「没有权限时断开实时连接」，账号服务、平台、Media 接口、存储和同步副本是假的；各个部分见 [product-client.spec.ts](../../../apps/web/src/app/product-client.spec.ts)「带账号令牌的请求因为没有权限被拒」、[relay-task-client.spec.ts](../../../apps/web/src/app/relay-task-client.spec.ts)「接单、查询、取结果、确认、封存和清理都走页面给的入口」、[media-task-runner.spec.ts](../../../apps/web/src/app/media-generation/media-task-runner.spec.ts)「提交、续接和删除任务都走页面给的入口」、[media-generation.spec.ts](../../../apps/web/src/app/media-generation/media-generation.spec.ts)「上传和清理临时音频时没有权限被拒」、[supabase-auth.spec.ts](../../../apps/web/src/app/supabase-auth.spec.ts)「核对通过以后再核对，一时没成」、[product-workspace.spec.ts](../../../apps/web/src/app/product-workspace.spec.ts)「没有权限时断开实时连接」、[product-image-references.spec.ts](../../../apps/web/src/local-data/product-image-references.spec.ts)「同步时分清没有权限和一时连不上」「推送被拒以后，同步包读远端的行」；停用账号、撤销会话、停用应用和撤销角色以后，`media_sync_capabilities` 在真实平台数据库和 PostgREST 上都答 403（`verify-database.mjs`）。独立部署在本地 Supabase 和真实实时服务上走过，见 [product-local.spec.mts](../../../apps/web-e2e/src/product-local.spec.mts)：「媒体访问停用以后，点「立即同步」就断开实时连接」和「……点「刷新积分」……」，断开后不再重连，恢复后重新连上；「同步开着、页面一直不动：媒体访问停用以后，下一次每分钟的核对就断开」，时间是拨快的；「推送途中媒体访问停用：断开，草稿留在本机；恢复以后再同步，照样推上去」；「同步开着时账号服务暂时不可用：切回页面没核对成，登录和实时连接都留着，恢复以后自己核对」。联合部署没有在浏览器里用真实实时服务走过；Admin 的断开时机和怎样重新进入只按协作包代码核对，没有运行验证。

## 实现文件

- [发布命令](../../../deploy/self-sso-hosted/release.mjs)、[tag 部署工作流](../../../.github/workflows/deploy-self-sso-hosted.yml)
- [发布说明和运行时配置](../../../deploy/self-sso-hosted/README.md)
- [联合部署的授权 SQL](../../../deploy/self-sso-hosted/media-sso.sql)、[真实服务验证](../../../deploy/self-sso-hosted/verify-database.mjs)
- [后台登录会话](../../../apps/admin/src/app/console/console-session.ts)
- [浏览器预发测试](../../../apps/web-e2e/src/sso-preview.spec.ts)

## References

- 浏览器任务：`pnpm nx run aiao-media-e2e:self-sso-hosted-e2e`。
- 预发 Node 入口：`pnpm nx run aiao-media-api:node-test`。

- 业务授权与真实数据服务：`pnpm nx run aiao-media:self-sso-hosted-database-test`，通过环境变量提供平台 checkout。
