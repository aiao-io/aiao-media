# 媒体生产能力调研

日期：2026-12-24。为 [D-24](../decisions.md#d-24直连供应商按用量计积分并设成本上限)、[D-25](../decisions.md#d-25生成内容带-ai-标识原始文件不改写)和 [D-27](../decisions.md#d-27从单个素材到成片分四个阶段) 提供依据。这里只记录当天看到的事实和由此得出的差距，范围以决策为准。

目标由产品负责人提出：参考 LiblibAI，让 Aiao Media 以后能生产所有媒体资源。

## 结论

1. 产品形态主要参考 LiblibAI 旗下的 LibTV，不照搬 LiblibAI 主站。主站的重点是模型聚合、LoRA 训练和社区，LibTV 的重点是把素材组织成片。
2. 现有音视频链路直连不了 MiniMax 和 Seedance 的视频接口。要先补异步任务，其他阶段都建立在它上面。
3. 视频按秒和分辨率计价，官方价目的 5 秒样例最多相差约 40 倍。现有的每次固定积分不能直接用于视频。

## 参考产品

查看方式：2026-12-24 用浏览器打开公开页面，未登录。画布、剪辑器和 Agent 没有实际操作，下表的 LibTV 功能来自它自己的更新记录。

| 产品                                                                | 看到的内容                                                                                                        |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [LiblibAI 图片生成](https://www.liblib.art/ai-tool/image-generator) | 模型列表 21 个，多数支持多张参考图；另有风格模型（LoRA）                                                          |
| [LiblibAI 视频生成](https://www.liblib.art/ai-tool/video-generator) | 模型列表 25 个；同一输入框可放视频、图片、音频作参考。同页还有数字人和动作模仿                                    |
| LiblibAI 其他入口                                                   | WebUI、ComfyUI、LoRA 训练、AI 应用、工作流、作品社区                                                              |
| [LiblibAI 开放 API](https://www.liblib.art/apis)                    | 100 积分为 1 元；标准计划 QPS 1、并发 5。接口说明最近修改于 2 月 6 日，可见部分列出工作流和五款图片模型，比主站旧 |
| [LibTV 更新记录](https://www.libtv.com/feature-updates)             | 节点画布、Agent、剧本、分镜、角色资产、配音与音乐、剪辑、3D 预演、代码成片                                        |
| [LibTV Skill](https://github.com/libtv-labs/libtv-skills)           | 外部 Agent 用 Access Key 建会话、上传图片和视频、轮询消息、下载结果                                               |

不建议把 LiblibAI 的开放 API 当作本产品的供应商：可见文档没有覆盖主站的新模型，而且多一层转售。

## 供应商接口

以下来自供应商官方文档，没有实际调用。

| 项目         | MiniMax 视频（[建任务](https://platform.minimax.io/docs/api-reference/video-generation-v2-create.md)、[查询](https://platform.minimax.io/docs/api-reference/video-generation-v2-query.md)） | Seedance（[建任务](https://docs.byteplus.com/docs/en/modelark/create-video-generation-task-api.md)）            |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 调用方式     | 建任务返回任务号，再查询；支持回调                                                                                                                                                          | 同左                                                                                                            |
| 任务可查时间 | 7 天                                                                                                                                                                                        | 7 天                                                                                                            |
| 结果         | 有时效的下载地址，过期后重新查询可得新地址                                                                                                                                                  | 下载地址 24 小时有效，示例主机与接口主机不同                                                                    |
| 时长         | 4～15 秒                                                                                                                                                                                    | 2.6 与 2.5 为 4～30 秒，2.0 为 4～15 秒                                                                         |
| 参考素材     | 首帧、尾帧；或最多 9 图、3 视频、3 音频，合计不超过 12 个。两种方式不能混用                                                                                                                 | 首帧、首尾帧；或参考图、视频、音频，数量随型号变化                                                              |
| 计价         | [按输出秒数和分辨率](https://platform.minimax.io/docs/guides/pricing-paygo.md)，H3 旗舰系列每秒 0.025～0.13 美元；视频输入另按秒计，前 5 张图片免费                                         | [按 token](https://docs.byteplus.com/docs/en/modelark/model-pricing.md)，由时长、宽高和帧率算出；生成失败不收费 |

官方价目中，5 秒无视频输入的样例差距如下：

| 型号与规格                   |  5 秒约合 |
| ---------------------------- | --------: |
| MiniMax-H3-Lite 480P         | 0.13 美元 |
| MiniMax-H3 768P              | 0.40 美元 |
| MiniMax-H3 2K                | 0.65 美元 |
| Seedance 2.6 Flash 480p 原价 | 0.25 美元 |
| Seedance 2.6 720p 原价       | 1.26 美元 |
| Seedance 2.6 4K 原价         | 5.05 美元 |

音乐：[MiniMax 音乐接口](https://platform.minimax.io/docs/api-reference/music-generation.md)自 2026-08-20 起不对新用户开放，已付费用户可以继续用。它需要歌词或纯音乐标记，默认以十六进制返回音频，采样率最高 44.1 kHz。

## 与现有实现的差距

代码结论来自阅读 `main` 的 `dabfb88`，没有向真实供应商发请求。

| 方面     | 现状与代码位置                                                                                                                                                                                                                  | 影响                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| 线上     | 当天请求正式站：`GET /api/models` 只返回一个图片模型，`GET /api/media/capabilities` 返回 404                                                                                                                                    | US-111 的四类能力没有上线                                                   |
| 视频调用 | [relay-task.ts](../../apps/api/src/relay-task.ts) 的 `dispatch` 只发一次请求，`relayTaskLimits.upstreamMs` 为 180 秒，没有查询步骤                                                                                              | 供应商只返回任务号时，`answer` 记为待核对并保留积分预占，而上游任务已经建立 |
| 结果下载 | [media-provider.ts](../../apps/api/src/media-provider.ts) 的 `resolveMediaResponse` 要求结果地址与接口同源                                                                                                                      | 放在其他域名的结果会被拒绝                                                  |
| 音乐     | `upstreamBody` 发送 `duration_seconds`、`instrumental`，`audioFromJson` 按 Base64 读取                                                                                                                                          | 与 MiniMax 音乐接口的字段和十六进制返回不符                                 |
| 音频格式 | `validateAudioResultMetadata` 只接受 32 kHz 单声道 WAV                                                                                                                                                                          | 不接受 44.1 kHz 立体声音乐                                                  |
| 参考素材 | 图片只接受一张 4 MiB 以内的参考图；`TextToVideoJobRequest` 没有素材字段；[media-input-api.ts](../../apps/api/src/media-input-api.ts) 只收 `audio/wav`                                                                           | 做不了首尾帧、多图参考和角色一致                                            |
| 计费     | `mediaProviderInput` 直接取能力的固定 `credits`                                                                                                                                                                                 | 时长和分辨率不影响扣费                                                      |
| 创作组织 | [browser-media.ts](../../apps/web/src/local-data/browser-media.ts) 的 `LocalMediaAsset` 记录单个文件和任务，没有项目或镜头关系                                                                                                  | 同一支片子的素材只能靠提示词区分                                            |
| AI 标识  | 在 `apps`、`packages`、`deploy`、`requirements` 中搜索“水印”“标识办法”“AIGC”“C2PA”，没有找到本产品写入标识的实现。[MiniMax TTS 样本](../../packages/api-contracts/tests/fixtures/minimax-tts.wav)自带 `AIGC` 数据块，来自供应商 | 见 [MEDIA-US-115](../stories/generation/MEDIA-US-115-ai-content-label.md)   |

US-111 的视频和音乐用例使用本地模拟供应商，模拟的是一次请求就返回结果，所以没有暴露前三项差距。

## 没有核实的部分

- 两家供应商的账号、额度、国内与海外可用区域、商用条款，以及真实输出的编码格式。
- 音效供应商。只在 LibTV 看到同类功能，没有核对任何一家的接口。
- 《人工智能生成合成内容标识办法》是否适用于当前两套部署，需要产品负责人或法务确认。
