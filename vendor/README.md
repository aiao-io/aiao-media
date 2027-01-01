# 以文件安装的包

两个包都不发布到 npm。更新时放入新文件并改引用，不要覆盖同名文件：锁文件记着每个文件的完整性。

## 平台身份 SDK

`aiao-platform-auth-<版本>.tgz` 是平台仓库 `platform-auth` 的私有运行产物，由平台打包，Media 的 `pnpm-lock.yaml` 固定它的完整性与 Supabase peer 版本。

包里的说明和变更记录会随这个仓库公开，平台打包时检查过内容。

| 文件                           | sha256                                                             |
| ------------------------------ | ------------------------------------------------------------------ |
| `aiao-platform-auth-0.1.0.tgz` | `799bbaca7773e3cab76f4a0fda7d832788d356fa61c389711917da0e6b730f54` |

更新时审核平台源代码与产物清单，使用新的 SDK 版本，运行 `pnpm --filter @aiao/aiao-media --filter @aiao-media/admin add ../../vendor/<新版本>.tgz` 重新生成锁文件，再更新上表。不要原地替换已锁定的同一版本，不引用其它工作区的 checkout 或运行时远端脚本。

## 协作包

`aiao-rx-collaboration-<平台版本>-file.h<内容摘要>.tgz`（包名 `@aiao/rx-collaboration`，2026-12-24 之前叫 `@rx-admin-template/collaboration`）是 aiao-io/aiao 仓库 `packages/rx-collaboration` 的编译产物，管理端用它的客户端，命令服务用它的服务端、迁移和安装基线。

| 文件                                                    | 来源提交   | sha256                                                             |
| ------------------------------------------------------- | ---------- | ------------------------------------------------------------------ |
| `aiao-rx-collaboration-0.1.0-rc.1-file.h9a3c85174f.tgz` | `cb0162fc` | `b5ac249cd896701bf2790c073ceae91b54a42b1e4936f743b43fdc3af97bba96` |

来源提交就是候选版标签 `v0.1.0-rc.1`。平台发布 0.1.0 以后换成按正式版打的文件。

在上游仓库执行 `pnpm nx run rx-collaboration:pack` 打包，把 `dist/tarball/` 里的文件复制到这里，改 `apps/admin` 和 `apps/workbench` 的引用后重新安装，再更新上表。它依赖的 `@aiao/*` 由应用自己安装，必须与文件名里的平台版本相同，`scripts/ci/rx-version.mjs` 会检查。本仓库不带它的源码，要改的地方提给上游。

已经装过工作台的数据库换新版的次序，见[从 0.0.33 的协作包升上来](../deploy/supabase/workbench.md#从-0033-的协作包升上来)。
