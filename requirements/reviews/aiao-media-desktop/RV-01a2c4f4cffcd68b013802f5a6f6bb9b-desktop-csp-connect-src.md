---
id: RV-01a2c4f4cffcd68b013802f5a6f6bb9b
title: '桌面端 CSP connect-src 放开整个 https:，且实时通道 host 硬编码'
project: 'aiao-media-desktop'
status: Open
severity: 'P2'
anchors: ['apps/desktop/src-tauri/tauri.conf.json#app.security.csp']
affected_projects: []
related_findings: []
found_on_branch: 'refs/heads/main'
found_view: commit
found_snapshot: '6ec7fea2e8835a225ed9760f4df754a1c5b3574b'
found_range: project
found_base: null
created: 2026-12-30
updated: 2026-12-30
pr: null
---

# RV-01a2c4f4cffcd68b013802f5a6f6bb9b：桌面端 CSP connect-src 放开整个 https:，且实时通道 host 硬编码

## 问题与影响

`connect-src` 含 `https:`，等于允许页面连接任意 HTTPS 端点：一旦发生 XSS，数据外传不受 CSP 约束（`img-src` 同样放开 `https:`）。此外 Supabase realtime 的 `wss://...` host 硬编码在 CSP 里，与编译期注入的 `AIAO_SUPABASE_URL`（`project.json:22-24`）解耦，Supabase 项目迁移要同步改两处。固定域产品（API 域名已由编译期与运行期双保险钉死）不需要这么宽的 CSP。

## 证据与根因

- `apps/desktop/src-tauri/tauri.conf.json:16`：`connect-src 'self' ipc: http://ipc.localhost https: wss://ormkzbdvjuikszgzdnno.supabase.co/realtime/v1/websocket`；同段 `img-src` 含 `https:`。
- `apps/desktop/src-tauri/src/main.rs:26-30`：API 域名编译期钉死为 https://media.aiao.io，说明产品为固定后端，CSP 可以收窄。

## 修复方向

`connect-src` 收窄为 `'self'` + `https://media.aiao.io` + 编译期已知的 Supabase REST/realtime host；`img-src` 按同样思路处理（远程作品缩略图若来自 Supabase storage，放行对应域名）。

## 处理记录

### EV-01a2c4f583d801285ceb7aa510c68471：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：CSP 对连接与图片域放开过宽，且实时 host 硬编码与构建配置解耦。
- 验证：实际执行 `grep -n 'connect-src' apps/desktop/src-tauri/tauri.conf.json` 确认；未做 XSS 实证（防御纵深类问题）。
- 剩余事项：列出桌面端实际需要连接的全部域（API、Supabase REST/realtime/storage）后逐域放行。
