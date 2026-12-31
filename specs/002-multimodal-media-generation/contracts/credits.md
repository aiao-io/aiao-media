# 积分预占、结算与释放契约

## Existing interface

继续复用 `RelayCredits`。

- `reserve({ taskId, ownerId, cost, fingerprint, tokenHash })`
- `finish(taskId)`：图片已经生成好，让出账号的名额，不动积分
- `complete(taskId)`
- `release({ taskId, ownerId, cost, fingerprint, tokenHash })`

实现使用 `BackendRelayCredits` 和现有产品 RPC。

- `media_reserve_generation`：预占额度，同时记下能力类型、模型标识和显示名，供后台的任务列表使用；图片还要数账号正在生成的张数，到上限就整笔回滚，回 `PT429`
- `media_finish_generation`
- `media_settle_credits`
- `media_abort_task`：参数与 `media_reserve_generation` 相同；还没接单就放弃的任务也留下同样的记录

`media_reserve_task`、`media_reserve_credits` 与 `media_abort_credits` 只为升级期间仍在运行的旧版 API 保留，新代码不再调用。

## Lifecycle

| 任务情况                             | 积分动作   | 任务语义                              |
| ------------------------------------ | ---------- | ------------------------------------- |
| 参数、目录或输入校验失败             | 不预占     | 请求在上游之前被拒绝                  |
| 登录有效且余额足够                   | 原子预占   | 任务进入 `queued` 或 `processing`     |
| 余额足够，但图片已到账号上限         | 不预占     | 不留记录，同一个标识以后还能提交      |
| 图片已生成，设备还没取回             | 保留预占   | 让出名额，积分等取走再结算            |
| 上游明确拒绝、确定超时或结果无法验证 | 释放       | 任务进入 `failed`                     |
| 取走结果（`/result`）                | 结算一次   | 扣成才交出内容，账本为 `charged`      |
| 取走以后放弃、删除或过期             | 不退       | 账本保持 `charged`                    |
| 接单或结算应答未知                   | 保留预占   | 任务进入 `needs_review`，禁止自动重发 |
| 任务过期                             | 释放并清理 | 服务端 alarm 负责最终一致性           |

## Idempotency

- `taskId`、token hash、请求 fingerprint 三者共同保护重复提交。
- fingerprint 覆盖provider instance、能力版本、操作、模型、所有参数、规范化文本和 ASR 输入 SHA-256。
- 同一 fingerprint 的重复 `PUT` 返回原任务状态，不调用 provider，不重复预占。
- 同一任务的 `result`、`confirm`、`discard` 和 `release` 允许重复请求，但最终账本只能处于一个终态。
- 账本服务暂不可用时任务和 alarm 保留恢复信息，客户端不通过新任务规避错误。

## User-visible balance behavior

客户端在提交前刷新可用积分用于提示，但服务端原子预占是唯一准入判断。余额、预占、流水和图片上限的读取使用现有 `/api/credits`。任务卡片必须能够显示处理中、已结算、已释放和待核查状态。
