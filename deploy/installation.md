# 首次安装

self-hosted 使用同源 `/admin/` 完成首次设置。未初始化时用户端自动进入此页面；完成后此页面变为管理员登录，不能再次创建首个管理员。Cloudflare 部署暂时没有管理端，不能在页面上安装，见下文。

## self-hosted

以下步骤由 `pnpm nx run aiao-media:self-hosted-install-test` 从空环境完整走一遍，CI 每次都跑，镜像和命令与这里相同。它的证书是自签的，邮件服务器是假的，所以证书申请和发信要在真机上核对。

1. 在目标主机准备部署文件。它会同时构建并复制 API 和命令服务的运行产物；部署密钥和一次性安装密钥保存在忽略的 `tmp/self-hosted/.env`，再次运行保留原值。

   ```bash
   AIAO_DEPLOY_ORIGIN=https://<canonical-host> AIAO_DEPLOY_ALIASES=<alias-hosts> \
     pnpm nx run aiao-media:prepare-self-hosted
   ```

2. 在 `.env` 中填写 `SMTP_HOST`、`SMTP_PORT`、`SMTP_USER`、`SMTP_PASS` 和 `SMTP_ADMIN_EMAIL`，可选填写 `SMTP_SENDER_NAME`。邮件未配置时 Compose 会拒绝启动，避免密码恢复和邀请流程静默失效。
3. 运行 `pnpm nx run aiao-media:release-check`，把完整 `apps/web/dist/browser` 复制到部署目录的 `web/`，其中包含 `admin/`。以后更新时保留持久数据目录和 `.env`。

   以下命令都在部署目录（`tmp/self-hosted`）里执行。

4. 启动数据库、账号、存储和网关，再初始化空数据库。账号和存储服务第一次启动时会建自己的表，初始化要用到，所以先启动它们。`new-project.sql` 只用于空数据库，已有数据的按[升级说明](supabase/platform-services.md)逐个执行升级包。

   ```bash
   docker compose up -d --wait kong
   docker compose exec -T db psql -X -v ON_ERROR_STOP=1 -U supabase_admin -d postgres \
     < web/admin/new-project.sql
   ```

5. 启动 API 和入口。

   ```bash
   docker compose up -d --wait api caddy
   ```

6. 访问站点，使用 `.env` 中的 `MEDIA_INSTALLATION_BOOTSTRAP_SECRET` 和至少 12 位管理员密码完成首次设置，再登录后台。本机 Supabase 地址和密钥自动使用部署配置。
7. 安装内容工作台，用刚建好的管理员初始化，打包的模板在这一步导入。查账号标识用第一条命令。

   ```bash
   docker compose exec -T db psql -X -At -U supabase_admin -d postgres -c 'SELECT id, email FROM auth.users'
   docker compose run --rm workbench-install install
   docker compose run --rm workbench-install service-password
   docker compose run --rm \
     -e ADMIN_TEAM_ID=aiao-media \
     -e ADMIN_INITIAL_USER_ID=<账号的 UUID> \
     -e MEDIA_WORKBENCH_ENVIRONMENT=production \
     workbench-install init
   ```

8. 启动命令服务，刷新后台。不要在第 7 步之前启动它：那时它会反复重启。

   ```bash
   docker compose up -d --wait workbench
   ```

第 7、8 步各项设置的含义、升级、回退和应急做法见[内容工作台](supabase/workbench.md)。

## Cloudflare

用自己账号服务的 Cloudflare 站点暂时没有管理端，`/admin/` 是一页说明，新站点不能在页面上完成首次设置。平台统一登录的版本带管理端，见[联合部署](cloudflare/joint.md)。已经初始化过的站点照常升级和使用。现状、影响和发布步骤见 [Cloudflare 部署](cloudflare/local-first-pages.md#管理端)。

账号邮件、注册开放策略和站点 URL 由 Supabase 项目维护，不随部署改变。

## 灵感页的首批模板

用户端不内置模板。self-hosted 在上面第 7 步初始化工作台时导入首批 11 个，不用另外执行 SQL，之后在后台改。没有启用工作台的部署（包括 Cloudflare）执行一次 `apps/web/dist/browser/admin/seed-templates.sql`，做法和限制见[首批提示词模板](supabase/platform-services.md#首批提示词模板)；不执行时灵感页是空的。

## 状态与恢复

首次初始化要填 `.env` 里的 `MEDIA_INSTALLATION_BOOTSTRAP_SECRET`。服务端密钥保存在服务器 SQLite 或 Durable Object 存储中，公开接口只返回 URL 和公开 Key；管理员密码仅用于创建/验证账号，不写安装状态。

服务检查失败时可以修正配置后重试。开始创建账号后，保留原服务配置，管理员邮箱可以修改；账号尚未创建时使用填写的邮箱和密码新建，已经创建的账号验证原密码。失败记录不锁定邮箱。数据库授权和安装完成回执可重复确认；并发提交只接受一次。完成后刷新或重启不会重新开放安装。

已有管理员时，先验证原账号与管理员权限，不创建额外账号。邮箱已存在时继续验证原密码；密码不正确会明确提示，可以修正后重试，不会覆盖密码。

不要删除安装数据来重置密码。备份 self-hosted 的安装数据库和应用数据库；Cloudflare 保留 Installation 对象。密码恢复使用既有账号恢复或可信运维流程。

用户端在线读取安装后的公开配置，无需重新构建；浏览器只缓存这些公开值以支持离线启动。后台的登录会话（含续期凭据）存在这台浏览器里，和用户端分开存，会自动续期，退出后清除；邮箱密码登录和平台统一登录都一样。公用电脑用完要退出。服务端密钥不会存到浏览器里。

## 断网打开与换版

用户端和后台各有一个离线脚本：`/offline-worker.js` 管用户端，`/admin/offline-worker.js` 只管 `/admin/`，两边的缓存互不相干。联网打开过一次以后，断网也能打开：

- 后台能用工作台里已经取回本机的内容。用户、积分、供应商密钥这些运营页要联网，断网时页面会说明，网络恢复后自己继续。
- 断网时打开或刷新后台，只沿用最近一次联网确认过的登录，最长到访问令牌到期（默认一小时），之后要联网才能继续。已经开着的页面不受这个时限管，断网期间一直能看、能改本机的内容；成员在这期间被停用或移出的，联网以后就推送不了。
- 缓存里只有页面、脚本、样式和本机数据库的程序文件。接口的响应、账号资料和密钥都不存。

换版时留意：

- `admin/` 里的文件打包以后不要再改。离线脚本记着每个文件的摘要，对不上就装不上，后台在线能用、断网打不开。`aiao-media:release-check` 会核对。
- 新开的页面马上是新版；已经开着的旧页面继续用旧版，全部关掉以后浏览器才清掉旧版。
- 回退只要换回旧的静态文件。后台换成说明页，或者退回没有离线脚本的版本，也不用另外处理：浏览器下次联网打开 `/admin/` 时发现脚本没有了，就停用并清掉后台的离线缓存。所以不能单独留下旧的 `/admin/offline-worker.js`。
- 自己加反向代理或 CDN 时，`/admin/offline-worker.js` 不能缓存，也不要给它加 `Service-Worker-Allowed`。
