# Supabase Edge Functions

`admin-api` 供 schema 32 之前的旧版 Admin 使用。新版 Admin 的用户、积分、操作记录和账户信息直接调用数据库函数 `media_console_*`（见[迁移 032](../migrations/032-console-functions.sql)），不再调用它；等线上确认没有旧版 Admin 的请求后删除。

浏览器只携带 Supabase Auth 的普通 JWT，Edge Function 在函数内部使用 `SUPABASE_SERVICE_ROLE_KEY`。不能把 service role key 放进浏览器或同步节点。

## 本地启动

```bash
pnpm nx run aiao-media:supabase-up
```

本地 Docker Compose 会启动 `admin-api` Edge Runtime，通过 Kong 的 `/functions/v1/admin-api` 路由访问。`aiao-media:dev` 也会启动该服务；本地凭据来自 `infra/supabase/.env`，只传给服务端容器，不提交。

托管 Supabase 环境通过 Dashboard 或 CLI 配置同名 secrets：

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`

部署前运行：

```bash
supabase functions deploy admin-api --no-verify-jwt
```

函数自身会验证 `Authorization: Bearer <Supabase access token>`，因此部署入口关闭 Supabase CLI 的通用 JWT 检查不会放宽权限边界。所有特权调用仍必须通过管理员 membership 和账号状态校验。
