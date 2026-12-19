---
id: RV-01a29034f65671e2b52230189766e55d
title: '浏览器拒绝下载后仍显示 ZIP 备份已导出'
project: 'aiao-media'
status: Resolved
severity: 'P2'
anchors: ['apps/web/src/platform/local-backend.ts#saveDownload', 'apps/web/src/app/local-image-mvp.ts#exportBackup']
affected_projects: []
related_findings: []
found_on_branch: 'refs/heads/codex/requirements-delivery'
found_view: commit
found_snapshot: 'ed246007443230362aad996e30f7fd82ff2c0a36'
found_range: project
found_base: null
created: 2026-12-20
updated: 2026-12-20
pr: https://github.com/aiao-io/aiao-media/pull/22
---

# RV-01a29034f65671e2b52230189766e55d 浏览器拒绝下载后仍显示 ZIP 备份已导出

## 问题与影响

用户可能误以为已经保存备份，在更换设备或清理浏览器数据前没有检查下载文件。该问题影响限制下载的 Web 环境。原图和草稿仍保留在当前工作区，按 P2 记录。

## 证据与根因

在 `ed246007443230362aad996e30f7fd82ff2c0a36` 上，`apps/web/src/platform/local-backend.ts:62-70` 的 `saveDownload` 调用链接的 `click()` 后直接返回 true。`apps/web/src/app/local-image-mvp.ts:1550-1556` 据此宣称备份已导出。实际浏览器可以在点击之后取消下载。原图链接也缺少确认下载结果和恢复操作的提示。

## 修复方向

区分浏览器已发起下载和桌面系统已确认写入。浏览器提示核对下载记录和允许下载后重试，取消或失败时保留输入、备份来源和原图。

## 处理记录

### EV-01a29034f6567cda9b8f9cb5f526497b 发现

- 时间为 2026-12-20T05:28:25+08:00。
- 操作为 review/independent，执行者为 ai，OpenAI/GPT-6，会话 `01a28f85-f8f2-7b52-a0af-2ccbaf83cddf`。
- 输入和输出代码快照均为 `ed246007443230362aad996e30f7fd82ff2c0a36`，状态从未登记转为 Open。
- 在新增移动触控用例中对原提交的 Web 产物运行 `pnpm exec playwright test -c apps/web-e2e/local-first.config.ts --grep 浏览器拒绝下载时`。Chromium 在该独立上下文中拒绝下载，回执为 canceled，实际目录无 ZIP 文件。界面仍显示已导出，原图下载也未提示用户核对。
- 待验证允许下载后原图、备份及草稿可用，且不重复生成。

### EV-01a29034f65677bdb4dc365d9d64a8e1 修复

- 时间为 2026-12-20T05:30:11+08:00。
- 操作为 fix，执行者为 ai，OpenAI/GPT-6，会话 `01a28f85-f8f2-7b52-a0af-2ccbaf83cddf`。
- 输入快照为 `ed246007443230362aad996e30f7fd82ff2c0a36`，输出快照为 `0544a21ecf0093df3968f140aeb1474f7fbe585d`。状态从 Open 转为 Fixed。
- `apps/web/src/platform/local-backend.ts` 在浏览器发起下载后返回 requested，发起失败也安排释放临时文件地址。`apps/web/src/app/local-image-mvp.ts` 只在桌面返回确认时报告已导出。Web 端提示核对下载记录并说明重试方式。
- `AIAO_PLAYWRIGHT_CHANNEL=chromium pnpm exec playwright test -c apps/web-e2e/local-first.config.ts --grep 移动触控隔离验收` 全部 4 项通过。Web 与 E2E 类型检查和 lint 通过，桌面构建通过。待独立核对下载产物和完整测试。

### EV-01a29034f65677138928e2710c60ab3a 复核

- 时间为 2026-12-20T05:30:52+08:00。
- 操作为 verify，执行者为 ai，OpenAI/GPT-6，会话 `01a28f85-f8f2-7b52-a0af-2ccbaf83cddf`。
- 输入和输出代码快照均为 `0544a21ecf0093df3968f140aeb1474f7fbe585d`，状态从 Fixed 转为 Resolved。
- 复查本次测试目录，允许下载后实际存在 PNG 和 ZIP。用 Python 标准库独立核对 ZIP 的 CRC、草稿、原图及清单摘要。两份 PNG 均为 237 字节，SHA-256 同为 `26dc5fd3704ec4326753aa45e56b301d00f4f31cb57fa0ad57c69c7341816aea`。
- `pnpm nx run aiao-media:coverage --args='--maxWorkers=2'` 通过 63 个文件、1,061 项测试。`pnpm nx run aiao-media-desktop:test --skip-nx-cache` 通过 2 项原生文件导出测试。
- 本次关闭浏览器误报问题。MEDIA-US-107 的真实移动系统下载和存储限制仍待实测。
