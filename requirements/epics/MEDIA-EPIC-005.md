---
id: MEDIA-EPIC-005
status: In Progress
startDate: 2026-12-22
targetDate: TBD
owner: jimmy
---

# 管理端共享工作台

## 愿景

管理端成员在同一个工作台里改提示词模板、图片模型和音视频能力，合并进主干后立即对用户生效；用户、积分和供应商密钥在同一个管理端里在线操作。决策见 [D-22](../decisions.md#d-22管理端改用共享工作台)，做法、分阶段计划和词表见[实施计划](../plans/admin-workbench-20261222.md)。

## 为什么单列一个 Epic

[MEDIA-EPIC-003](MEDIA-EPIC-003.md) 按账户、作品库和业务管理的产品能力分组。本史诗整体替换管理端的外壳、内容编辑方式和部署组成，5 个故事按同一套分阶段计划推进，共用工作台、命令服务和数据库安装链。

## 目标

- [ ] 工作台数据库和命令服务能在本地、独立部署和联合部署上安装、重复安装和回退（[MEDIA-US-009](../stories/platform/MEDIA-US-009-workbench-service.md)）
- [ ] 管理端换成共享工作台的外壳，运营页不依赖工作台也能用（[MEDIA-US-209](../stories/account/MEDIA-US-209-admin-shell-operations.md)）
- [ ] 成员按角色登录和使用管理端（[MEDIA-US-210](../stories/account/MEDIA-US-210-admin-members-sign-in.md)）
- [ ] 提示词模板在分支上改、合并即生效，用户端只认线上目录（[MEDIA-US-309](../stories/local-first/MEDIA-US-309-template-workbench.md)）
- [ ] 模型和能力走合并，密钥单独管理，任务台账有数据（[MEDIA-US-310](../stories/local-first/MEDIA-US-310-capability-workbench.md)）

## 故事

> 本清单只列范围，**不带状态**。状态见[状态概览](../status-overview.md)（真相源是各 story 的 YAML `status`）。

- [MEDIA-US-009 工作台命令服务、数据库安装和部署](../stories/platform/MEDIA-US-009-workbench-service.md) (High)
- [MEDIA-US-209 管理端新外壳与运营页](../stories/account/MEDIA-US-209-admin-shell-operations.md) (High)
- [MEDIA-US-210 管理端成员、角色和登录](../stories/account/MEDIA-US-210-admin-members-sign-in.md) (High)
- [MEDIA-US-309 提示词模板走分支和合并](../stories/local-first/MEDIA-US-309-template-workbench.md) (High)
- [MEDIA-US-310 能力目录、供应商密钥和任务台账](../stories/local-first/MEDIA-US-310-capability-workbench.md) (High)

## 范围之外

- Cloudflare 部署的命令服务和管理端。联合部署的归 [MEDIA-US-010](../stories/platform/MEDIA-US-010-cloudflare-joint.md)，现有站点的仍不做。
- 运营概览首页、带封面的模板画廊、带参数的模板。
- 用户端路由、存储键、数据库和 OPFS 标识的改动。
- 在本仓库另带一份协作包源码。
