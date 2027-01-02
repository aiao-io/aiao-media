---
id: RV-01a2c4f4d0090cb443956b15a8c68278
title: '必需检查与分支保护依赖仓库设置，仓库内无法自证'
project: '@aiao-media/product'
status: Open
severity: 'P1'
anchors: ['.github/workflows/ci.yml#on']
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

# RV-01a2c4f4d0090cb443956b15a8c68278：必需检查与分支保护依赖仓库设置，仓库内无法自证

## 问题与影响

`gate`、`pr-title` 作为必需检查、分支保护规则等是 GitHub 仓库设置，仓库内无法自证。若管理员漏配或误改（例如换组织、重建仓库），PR 标题检查可被跳过、合并前 gate 可被绕过，且没有任何 CI 失败提示。`workflow-gate.spec.mjs` 保证 job 不加 gate 会被单测挡住，但「必需检查」本身不在仓库内。

## 证据与根因

- `.github/workflows/ci.yml:1-13`：注释要求把 `gate` 与 `pr-title` 设为必需检查。
- `.github/workflows/pr-title.yml:14-19`：解释 pr-title 为何不能并入 ci.yml。
- 评审中未发现真实的 CI 覆盖缺口；本条是「配置无法从仓库自证」的治理缺口。

## 修复方向

在 README 或 `requirements/` 记录一份分支保护/必需检查清单；或加定期核对（`gh api repos/.../branches/main/protection` 检查脚本，如作为 `scripts/audit/` 下的只读核对命令，手动或定期运行）。

## 处理记录

### EV-01a2c4f583e5881fd4624ddde59ba45e：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：必需检查/分支保护是仓库外设置，无仓库内核对机制。
- 验证：评审代理阅读全部 workflow 文件核对；未调用 gh api（需要仓库权限，标注疑似）。
- 剩余事项：确认当前仓库的实际保护设置后决定核对机制。
