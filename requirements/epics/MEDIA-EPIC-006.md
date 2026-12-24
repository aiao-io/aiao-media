---
id: MEDIA-EPIC-006
status: Backlog
startDate: TBD
targetDate: TBD
owner: TBD
---

# 项目与成片

> 依据 [D-27](../decisions.md#d-27从单个素材到成片分四个阶段)，尚未开工。

## 愿景

让创作者在一个本机项目里完成从素材到成片：整理镜头和角色，在画布上批量生成，再剪辑、加字幕并导出。

## 为什么单列一个 Epic

[媒体生成](MEDIA-EPIC-002.md)负责得到单个可用的文件，本史诗负责把多个文件组织成一支片子。两者的数据、界面和关闭条件不同，后者大部分功能不需要登录或调用模型。

## 目标

- [ ] 按项目、镜头和角色整理素材（[MEDIA-US-401](../stories/projects/MEDIA-US-401-project-and-assets.md)）
- [ ] 在画布上连接素材并批量生成（[MEDIA-US-402](../stories/projects/MEDIA-US-402-canvas-and-batch.md)）
- [ ] 剪辑、加字幕并导出成片（[MEDIA-US-403](../stories/projects/MEDIA-US-403-timeline-and-export.md)）
- [ ] 用助手起草镜头计划，价值待证（[MEDIA-US-404](../stories/projects/MEDIA-US-404-creation-agent.md)）

## 故事

> 只列范围；状态以 story YAML 为准，汇总见 [状态概览](../status-overview.md)。

- [MEDIA-US-401 项目、镜头与角色资产](../stories/projects/MEDIA-US-401-project-and-assets.md) (Medium)
- [MEDIA-US-402 创作画布与批量生成](../stories/projects/MEDIA-US-402-canvas-and-batch.md) (Medium)
- [MEDIA-US-403 时间线剪辑、字幕与成片导出](../stories/projects/MEDIA-US-403-timeline-and-export.md) (Medium)
- [MEDIA-US-404 创作助手](../stories/projects/MEDIA-US-404-creation-agent.md) (Low，价值待证)

## 范围之外

- 多人实时协作和项目跨设备同步。
- LoRA 训练、ComfyUI 托管和模型社区。
- 数字人、动作模仿和 3D。
