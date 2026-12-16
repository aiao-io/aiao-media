# AI Review 规则与记录

本目录按项目保存代码问题，是不同 AI 模型与维护者之间的交接记录。只为有证据的问题建文件；修复、复核、异议与最终结论都追加在原文件里。
评审流程沿用 aiao-io/rxdb 的 [ai-code-review skill](https://github.com/aiao-io/rxdb/blob/bc30421ef23bed54ea596377141a8b91e7f42eb6/.agents/skills/ai-code-review/SKILL.md)（记账脚本 [`scripts/ai-review/ai-review.mjs`](https://github.com/aiao-io/rxdb/blob/bc30421ef23bed54ea596377141a8b91e7f42eb6/scripts/ai-review/ai-review.mjs)）；本仓库没有复制这套工具，记录格式与状态规则以本目录和 [CONVENTIONS.md](../CONVENTIONS.md#状态定义) 为准。

## 目录结构

```text
reviews/
  README.md
  review.template.md
  aiao-media-api/
    RV-<uuid>-<slug>.md
```

- 新问题写在 `requirements/reviews/<projectKey>/`，一个问题一个文件。`project` 字段填真实 Nx 项目名（如 `aiao-media-api`）；目录名 `projectKey` 是项目名去掉开头的 `@`、`/` 换成 `__`。
- 新 ID 是 `RV-` 加无连字符 UUIDv7，文件名可加 `-<英文 slug>`。旧的 `RV-001` 编号继续有效，不为迁移重新编号。
- 没有发现就不建目录，也不写空报告或「检查通过」条目。

## 记录跟着代码走

- 记录描述的是它所在那棵树的代码：写在被评审快照的检出位，随 merge / cherry-pick 一起走，不按分支另建副本。`found_*` 字段只记首次发现时的分支、快照与范围。
- 同一棵树里同一根因只留一份；合并后出现两份时，保留创建较早的一份，把另一份的事件按时间并入并删除重复文件，在保留的记录里追加一个 merge 事件写明来源 ID。
- 状态只对最近一次复核的快照成立；`Resolved` 不代表已经合入 main，也不代表别的分支修好了。
- 跨项目的同根因问题归根因项目，受影响方写进 `affected_projects`；相关但根因不同的记录写进 `related_findings`。

## 状态与证据

- 状态定义与转移表见 [CONVENTIONS.md](../CONVENTIONS.md#状态定义)。YAML `status` 是问题当前状态的事实源，正文事件保存依据；`Resolved`、`Dismissed`、`Accepted` 的记录都保留。
- 严重程度见 skill 的[评审标准](https://github.com/aiao-io/rxdb/blob/bc30421ef23bed54ea596377141a8b91e7f42eb6/.agents/skills/ai-code-review/references/rubric.md)。
- 证据写成行内代码 `path:line` 并注明快照 SHA，或用带 SHA 的 GitHub 永久链接；不写指向源码的相对链接：记录永久保留，需求门禁会校验本目录的相对链接，代码一改就红。

## 工作流

1. 评审发现问题：按 [review.template.md](review.template.md) 建记录，状态 `Open`，填写真实的快照、项目与评审者。
2. fix：按 ID 加载记录，先写回归测试；修完且检查通过才标 `Fixed`，检查没过就只追加事件。
3. verify：修复有效且必要验证通过，改为 `Resolved`；问题因其他改动消失、原发现不成立或维护者接受风险，按转移表改为 `Resolved`、`Dismissed` 或 `Accepted`。
4. dispute：不同意发现或认为不必修，追加反证与理由，标为 `Disputed`，等复核或维护者裁决。
5. 相关代码或前提变化时重新核对，必要时重开为 `Open`；旧的修复与处置证据保留。

每个事件写独立 eventId、实际执行者、时间、输入 / 输出快照、状态变化、结论、验证与剩余事项。模型版本取不到写 `unknown`。

## 历史记录

旧流程（`RV-XXX` 递增编号、修复后删除报告）已经完成的清理留在下面，保留历史证据；当前流程按上面的规则保留问题处置，不再执行修复后删除。删除前的完整记录可用 `git show <commit>:requirements/reviews/<路径>` 取回。

- RV-001 当前需求与开发进度评审：账号回归与真实服务入口已修，需求阶段、依赖与首发验收顺序已对齐；正式环境、真机和同步剩余项见对应 story 与[验收记录](../verification-report.md)。
