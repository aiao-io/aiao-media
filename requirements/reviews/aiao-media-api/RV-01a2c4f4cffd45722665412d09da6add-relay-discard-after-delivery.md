---
id: RV-01a2c4f4cffd45722665412d09da6add
title: '结果取回后仍可 discard 全额退款，恶意客户端可反复套利'
project: 'aiao-media-api'
status: Fixed
severity: 'P1'
anchors: ['apps/api/src/relay-task.ts#discard']
affected_projects: [aiao-media]
related_findings: []
found_on_branch: 'refs/heads/main'
found_view: commit
found_snapshot: '6ec7fea2e8835a225ed9760f4df754a1c5b3574b'
found_range: project
found_base: null
created: 2026-12-30
updated: 2027-01-01
pr: null
---

# RV-01a2c4f4cffd45722665412d09da6add：结果取回后仍可 discard 全额退款，恶意客户端可反复套利

## 问题与影响

服务端没有「结果已交付」的记录：客户端 GET `/result` 拿到密文后，仍可 POST `/discard` 释放预占获得全额退款。恶意客户端可反复「生成→下载→discard」，平台持续承担上游供应商成本而零收入。这是协议级信任边界：解密密钥在客户端（任务令牌派生），服务端无法验证客户端是否解密成功，所以「确认扣费」完全依赖客户端诚实。真实客户端不会这么做，但协议本身可被重放利用。

## 证据与根因

- `apps/api/src/relay-task.ts:571-583`：`result()` 校验 status=received 后直接下发密文，不写任何状态。
- `apps/api/src/relay-task.ts:594-601`：`discard()` 仅拒绝 `running` 或 `charged` 任务；`received` 且 `credit_state=reserved` 的任务直接 `releaseAndSchedule('needs_review')` 释放预占。
- `apps/api/src/relay-task.ts:584-593`：`confirm()` 扣费完全由客户端调用触发。
- README 第 82 行描述「图片验证失败通过 /discard 释放预占」——该设计假定客户端只在校验失败时 discard。

## 修复方向

最小方案：`result()` 首次下发时记录 `delivered_at`，`discard()` 对已交付任务拒绝或转人工/风控；按退款率对账号标记风控。协议文档（US-109 技术笔记/README）写明该信任边界与套利面，避免误以为 discard 是服务端验证过的退款。

## 处理记录

### EV-01a2c4f583d9c38f5777eb5a893b4b99：发现

- 时间：2026-12-30T11:18+08:00
- 操作：review/full
- 执行者：ai；anthropic/claude；会话 unknown
- 输入快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 输出快照：6ec7fea2e8835a225ed9760f4df754a1c5b3574b
- 状态：未登记 → Open
- 结论：下载与退款之间无服务端状态记录，协议信任客户端诚实。
- 验证：实际执行 `sed -n '560,605p' apps/api/src/relay-task.ts` 确认 result/discard/confirm 三段逻辑；未做真实套利请求（设计性判断，标注疑似）。
- 剩余事项：产品决策——记录 delivered_at 并限制退款，还是接受风险并文档化。

### EV-01a2cd3c7acb7b34ac8104f464a570e9：修复

- 时间：2027-01-01T01:53+08:00
- 操作：fix
- 执行者：ai；anthropic/claude-opus-5-6；会话 unknown
- 输入快照：4d10c30（main）
- 输出快照：ece0aa4（#92，分支 `fix/charge-on-result-delivery`，还没有合并）
- 状态：Open → Fixed
- 结论：用户确定按「取走就扣费」改，没有用原记录里的 `delivered_at` 方案。同样能白用的还有两条路，原记录没写：取走以后 `DELETE` 任务，或者等到 24 小时过期。现在 `/result` 先扣费、扣成了才交出内容，三条路都不再退；24 小时内重新取不重复扣，没有取走的照旧全额退回。验图改在服务端存结果之前做，不能交付的不扣。另外，任务状态里带着转写全文，不取结果也能免费拿到，已经去掉。
- 验证：服务端新用例放到旧代码上，45 项失败 18 项；修复后 `platform-relay` 45 项、`relay-task` 36 项、Node 运行时 16 项全部通过。契约包 370 项、web 2049 项、类型检查、lint 和需求检查通过。`multimodal` 端到端 17 项通过。`local-first` 端到端 133 项（Linux 虚拟机）：128 项通过，跳过 2 项，失败 3 项；其中「恢复联网后自动加载」换成有网卡的环境后通过，「参数面板只列模型开放的选项」和「进程内切换本机副本」在未改动的 main 上同样失败。
- 剩余事项：部署前已经存好、还没取走的结果没有经过服务端验图，取走时照样扣费，最多持续 24 小时。结构完整但像素解不开的图仍会扣费。验图的耗时还没有在真实 Cloudflare 上测。真实 PostgreSQL 的 `stack-test` 没有跑（Docker 没有启动）。
