---
id: RV-01a29022c1f37c8b990f397dd233c640
title: '原图队列忽略数据库只读和存储桶拒写的具体错误'
project: 'aiao-media'
status: Resolved
severity: 'P2'
anchors:
  [
    'apps/web/src/local-data/image-sync.ts#ImageSyncController',
    'apps/web/src/local-data/image-upload-queue.ts#ImageUploadQueue',
    'apps/web/src/app/local-image-mvp.ts#showImageQueue'
  ]
affected_projects: ['aiao-media-desktop']
related_findings: []
found_on_branch: 'refs/heads/codex/requirements-delivery'
found_view: commit
found_snapshot: '707fa13a3dcc334d4fe1d41ae328edff417e835f'
found_range: project
found_base: null
created: 2026-12-20
updated: 2026-12-20
pr: https://github.com/aiao-io/aiao-media/pull/22
---

# RV-01a29022c1f37c8b990f397dd233c640 原图队列忽略数据库只读和存储桶拒写的具体错误

## 问题与影响

MEDIA-US-305 AC6 要求原图上传受限时暂停并说明原因。只读状态下，选中两张原图后两张都会尝试写入，界面只显示两次失败。存储桶限制也会触发相同行为。原图仍在本机，限制解除后可手动恢复，按 P2 记录。

## 证据与根因

在 `707fa13a3dcc334d4fe1d41ae328edff417e835f` 上复核。

- `apps/web/src/local-data/image-sync.ts:472` 丢弃了 PostgREST 的 SQLSTATE。一次性 PostgreSQL 只读事务拒绝写入文件记录时返回 HTTP 405 和 `25006`。
- `apps/web/src/local-data/image-sync.ts:47` 只识别重复对象。小图写入超过桶上限或被拒时，实际 HTTP 状态都是 400，正文分别带 `EntityTooLarge/413` 和 `AccessDenied/403`。原字节回读失败时第 318 行也只使用 HTTP 状态。
- `apps/web/src/local-data/image-upload-queue.ts:341` 只对 HTTP 401、403、413、507 暂停。未识别的失败不能触发第 200 行的停止条件。

## 修复方向

在传输控制器保留原始状态并识别明确的错误码组合。队列保存暂停原因，重开后继续显示，限制解除后由用户明确重试。普通 400 和 405 仍只影响当前文件。

## 处理记录

### EV-01a29022c1f378c9a5b9922e6cb7932b 发现

- 时间为 2026-12-20T05:04:24+08:00。
- 操作为 review/independent，执行者为 ai，OpenAI/GPT-6，会话 `01a28f85-f8f2-7b52-a0af-2ccbaf83cddf`。
- 输入和输出快照均为 `707fa13a3dcc334d4fe1d41ae328edff417e835f`。状态从未登记转为 Open。
- 新增浏览器回归后，对该提交的 Web 产物执行 `AIAO_PLAYWRIGHT_CHANNEL=chromium node scripts/product/test-image-storage-local.mjs`。两张图均失败，待传数为零，缺少只读提示。后续在相同隔离环境单独复核了文件上限和拒写响应。
- 待修复暂停判定并核对重开、下载及重试。

### EV-01a29022c1f3754bb9d2359d62a38cee 修复

- 时间为 2026-12-20T05:09:54+08:00。
- 操作为 fix，执行者为 ai，OpenAI/GPT-6，会话 `01a28f85-f8f2-7b52-a0af-2ccbaf83cddf`。
- 输入快照为 `707fa13a3dcc334d4fe1d41ae328edff417e835f`，输出快照为 `2138e2da264bead8f8db3b54d30814da8cbb5b24`。状态从 Open 转为 Fixed。
- `apps/web/src/local-data/image-sync.ts` 与 `image-transfer-error.ts` 保留原始状态并提取暂停原因。`image-upload-queue.ts` 将原因写入既有记录，`apps/web/src/app/local-image-mvp.ts` 在重新打开后仍显示限制及恢复操作。
- 运行 `pnpm nx run aiao-media:test --args='image-sync.spec.ts image-upload-queue.spec.ts resumable-image-upload.spec.ts'`，127 项通过。Web 和 E2E 的 lint、类型检查通过。本机 `image-storage-test` 实测只读、单文件超限和权限拒写，均在第一次失败时暂停，未尝试第二张。
- 待复核恢复后两端的字节和完整回归。

### EV-01a29022c1f37610bfdf44cba3abe97c 复核

- 时间为 2026-12-20T05:11:46+08:00。
- 操作为 verify，执行者为 ai，OpenAI/GPT-6，会话 `01a28f85-f8f2-7b52-a0af-2ccbaf83cddf`。
- 输入和输出代码快照均为 `2138e2da264bead8f8db3b54d30814da8cbb5b24`。状态从 Fixed 转为 Resolved。
- 核对 `apps/web-e2e/scripts/image-account-switch-local.mjs:72-112` 和 `AIAO_PLAYWRIGHT_CHANNEL=chromium pnpm nx run aiao-media:image-storage-test` 的 8 项实测记录。只读时文件记录写入仅一次。换为文件限制后，重开仍保留暂停原因和未传的第二张。两张本机文件可下载，存储拒写后仍需明确重试。普通账号最终下载的两份私有对象与导入内容逐字节相同。
- `AIAO_PLAYWRIGHT_CHANNEL=chromium pnpm nx run aiao-media:coverage --args='--maxWorkers=2'` 的 63 个文件、1,060 项测试通过。核对普通 400、405 保留单图失败，重复对象仍须校验原字节，授权与容量暂停不改变本机数据标识。
- 本次关闭队列误判问题。MEDIA-US-305 AC6 的正式平台限制和恢复仍待验。
