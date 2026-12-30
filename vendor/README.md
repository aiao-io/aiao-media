# 以文件安装的包

两个包都不发布到 npm。更新时放入新文件并改引用，不要覆盖同名文件：锁文件记着每个文件的完整性。

## 平台身份 SDK

`aiao-platform-auth-0.0.1.tgz` 是平台仓库 `platform-auth` 的私有运行产物。来源版本对应平台提交 `3bbc810` 的 `packages/platform-auth` 实现，使用平台 `pnpm nx run platform-auth:sdk-package` 打包。Media 的 `pnpm-lock.yaml` 固定该 tarball 的完整性与 Supabase peer 版本。

更新时审核平台源代码与产物清单，使用新的 SDK 版本，运行 `pnpm --filter @aiao/aiao-media --filter @aiao-media/admin add ../../vendor/<新版本>.tgz` 重新生成锁文件。不要原地替换已锁定的同一版本，不引用其它工作区的 checkout 或运行时远端脚本。

## 协作包

`aiao-rx-collaboration-<平台版本>-file.h<内容摘要>.tgz`（包名 `@aiao/rx-collaboration`，2026-12-24 之前叫 `@rx-admin-template/collaboration`）是 aiao-io/aiao 仓库 `packages/rx-collaboration` 的编译产物，管理端用它的客户端，命令服务用它的服务端、迁移和安装基线。

| 文件                                                          | 来源提交   | sha256                                                             |
| ------------------------------------------------------------- | ---------- | ------------------------------------------------------------------ |
| `rx-admin-template-collaboration-0.0.31-file.h028f832b45.tgz` | `cb43766a` | `b1610694566035baf36065aeda79b3e60f442e664263072d10ec41ca87bc8b5c` |

在上游仓库执行 `pnpm nx run rx-collaboration:pack` 打包，把 `dist/tarball/` 里的文件复制到这里，改 `apps/admin` 和 `apps/workbench` 的引用后重新安装，再更新上表。它依赖的 `@aiao/*` 由应用自己安装，必须与文件名里的平台版本相同，`scripts/ci/rx-version.mjs` 会检查。本仓库不带它的源码，要改的地方提给上游。
