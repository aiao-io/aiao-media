# Aiao Media

self-hosted 与 Cloudflare 安装后首次访问统一进入 `/admin/`，配置账号服务和管理员邮箱、密码；步骤与恢复边界见[首次安装](deploy/installation.md)。

在仓库根目录启动本地开发环境：

```bash
pnpm nx dev aiao-media
```

需要 Node.js 26+、pnpm 和已启动的 Docker。首次运行自动初始化本地 Supabase 配置、拉起容器并迁移数据库、启动 Studio 管理页面，之后启动三个支持热更新的应用。

Web、Admin 和 API 就绪后自动打开[开发导航](http://127.0.0.1:8787/)，集中展示服务用途、入口、测试账号与密码、数据库连接信息，支持一键复制。测试账号在启动时自动创建并确认邮箱；再次启动保留账号 ID 和已有数据，恢复默认测试密码。管理员账号可登录独立 Admin，开发环境沿用预置账号，不执行生产安装向导。

Admin 使用 `rxdb-admin-template-angular` 的后台外壳：认证和首次安装仍由 Aiao Media API 负责，登录后通过模板的侧栏、主题、页签、偏好设置和命令面板管理用户、模板、平台积分、任务用量与操作审计。

无需自动打开浏览器时使用 `AIAO_DEV_OPEN=false pnpm nx dev aiao-media`。

| 服务              | 地址                                |
| ----------------- | ----------------------------------- |
| Web               | http://localhost:4300               |
| 开发导航          | http://127.0.0.1:8787/              |
| Admin             | http://localhost:4302               |
| API               | http://127.0.0.1:8787/api/templates |
| Supabase 管理页面 | http://127.0.0.1:54323              |
| Supabase API 网关 | http://127.0.0.1:54321              |
| PostgreSQL        | `127.0.0.1:54322`                   |
| 注册确认邮件      | http://127.0.0.1:54324              |

端口固定，Supabase 端口统一维护在已提交的 `infra/supabase/ports.env`；私有 `.env` 中的旧端口值不会生效。查看数据库、账号和 SQL 编辑器请打开 Studio；API 网关的根路径返回 404。Web 与 Admin 的 `/api/**` 都转发到完整的本地 Worker。

端口冲突时先停止占用服务，再重试启动，不自动换号；失败提示会列出占用进程的 pid、命令与目录。多个检出目录使用同一套固定端口，不能同时启动；可用 `COMPOSE_PROJECT_NAME` 隔离数据卷，已有数据卷的密码须与对应 `.env` 一致。

交互终端默认使用 Nx TUI，可切换查看 Web、API、Admin 与数据库日志。使用 `pnpm nx dev aiao-media --tui=false` 输出普通日志。

Ctrl-C 停止应用与日志进程；Supabase 容器继续运行并保留数据。Nx 被强制终止（如 `kill -9`）时，API、开发导航与日志进程会在数秒内自行退出，不会遗留进程占住固定端口。停止数据库：

```bash
pnpm nx run aiao-media:supabase-down
```

开发配置从 `infra/supabase/ports.env` 读取固定端口，从本地 `infra/supabase/.env` 读取凭据，不覆盖已有的 Worker `.dev.vars`。本地 Worker 的临时配置和服务端密钥生成在忽略的 `apps/api/.wrangler/local-dev/`，Web 应用只接收本地 URL 和公开 anon Key。

开发导航只由绑定 `127.0.0.1` 的本地 Worker 提供，包含本地测试账号和数据库密码，不进入 Web 静态资源或生产部署产物。JWT secret 和 service role key 不写入导航页面。

仅开发前端可继续使用 `pnpm nx serve aiao-media`，不需要 Docker。多检出目录的数据库卷与端口隔离、账号验收和生产形态预览见 [Web 开发说明](apps/web/README.md)。

平台生图、ASR、TTS、音乐和视频生成经真实平台账号、平台模型和积分账本完成，服务端不接受浏览器提交的供应商地址或 Key。

### 已有配音时添加 MiniMax 转写

1. 登录[本地后台的媒体平台](http://localhost:4302/platforms)，选择「新增能力」→「MiniMax 语音转文字」。表单预填上游模型 `asr-1.0` 和转写路径，确认供应商地址与账号区域匹配，填写本条能力的 API Key 和每次积分，点击「保存能力」。
2. 刷新列表可看到原有 TTS 和新增 ASR。修改积分时，打开 ASR 行的「编辑」，保留已有密钥。删除时核对能力名称再确认。
3. 用户登录后打开 [/asr](http://localhost:4300/asr)，上传目录限制内的短 PCM WAV，选择自动识别或指定语言。生成后可复制、下载文本，刷新后在作品库查看。

图片模型与旧能力目录仍可使用 JSON 批量导入。预览中的「移除」表示确认后会删除的条目。只填写一个目录时另一个目录及其凭据会保留；`[]` 会清空对应目录。日常新增一个能力请使用列表中的「新增能力」。

本地开发入口会自动应用 schema 29。已有 schema 28 的独立安装可从安装页取得 `/admin/upgrade-platform-capability.sql`。该迁移新增单条 RPC 和私有请求记录，沿用已有配置行及密钥，无需重新导入。

提示词模板在 Admin「模板」页编辑。在 `main` 配置分支提交并应用后，点击「发布模板到灵感页」，用户刷新即可读取新版。较早已应用的模板可在「待发布模板提交」中单独发布。新模板首次发布前须填写封面路径、替代文本、作者、来源和使用依据；已有公开版本只改标题时沿用原版署名。原创封面使用站内 /prompt-art/_.svg，社区参考封面使用 /image-examples/_.jpg 并填写 GitHub 或 X 的 HTTPS 来源链接。管理员可在「操作审计」展开模板发布记录，核对提交说明和发布时的展示字段差异。

`apps/api/.dev.vars` 只由开发脚本自动生成 Supabase Worker 基础凭据，不再作为图片、ASR、TTS、音乐或视频配置入口。首次启动后登录 Admin，在「媒体平台」中保存配置。图片模型的 `sizes/aspectRatios/qualities/complexities/counts`、Gemini 的 `imageOptions/thinkingLevels`，以及 ASR、TTS、音乐、视频的输入输出限制都在该页面维护。
现有 Supabase 项目先执行后台提供的 `/admin/upgrade-credits.sql`，包含 `012` 积分账本与 `013` 放弃封存迁移，在同一事务内升级；新项目初始化 SQL 包已同时包含两者。后台发放积分后，接单预占额度；上游失败或结果待核对释放预占。本机取得密文、解密并验证图片后通过 `/confirm` 幂等扣减；图片验证失败通过 `/discard` 释放预占。扣费应答丢失可用原任务令牌重试确认，不重复扣款。

服务端只加密暂存原始响应，不解析图片；Cloudflare 写入私有 R2，Node 写入私有数据目录。任务存储保存账号标识、额度、请求指纹、令牌摘要与状态。结清后删除结果；未取回结果在 24 小时后清理，清理前先确认积分已扣或已释放，账本故障时保留任务并重试。R2 的一天生命周期规则、真实客户端断开后的续接和 24 小时期满回收已在正式 Cloudflare 环境验收，记录见 [Cloudflare 实测](requirements/plans/relay-cloudflare-verification-20261115.md)；本地替身结果不能替代这些正式证据。

## 拆分说明

本仓库是 pnpm + [Nx](https://nx.dev) 单仓，2026-12-14 从 [aiao-io/rxdb](https://github.com/aiao-io/rxdb) 拆出（rxdb main `2d0224ad2` 加当时未合并的 #273 #275 #285 #286 #287 #288）。原来的产品根 `aiao-media/` 已提升为仓库根：应用在 `apps/`，产品私有包在 `packages/`，需求在 `requirements/`。

```bash
nvm use            # Node 26（.nvmrc）
pnpm install
pnpm nx graph
pnpm nx run-many -t lint test build
```

仓库根同时是 Nx 项目 `@aiao-media/product`（根 `project.json`）：`lint` 目标（`eslint .`）覆盖 `scripts/`、`infra/`、`deploy/` 等不属于任何应用的文件，与提升前的同名项目一致；`test` 目标跑 `scripts/ci/*.spec.mjs`，守住 CI workflow 的顺序约束。根 `package.json` 的 `nx.includedScripts: []` 不能删：否则 `build`、`test` 等根脚本会变成该项目的目标，`nx run-many -t build` 会递归调用自己。

### 拆分后的已知问题（English）

Resolved on `chore/deps-0.0.29-ci`:

- Dependencies
  - Every `@aiao/*` dependency is consumed from npm at `0.0.29`, including `@aiao/rxdb-i18n`, `@aiao/rxdb-i18n-angular`, `@aiao/rxdb-admin` and `@aiao/rxdb-admin-angular` (first published with 0.0.29).
  - Toolchain packages the rxdb root used to provide are declared here (`@eslint/js`, `angular-eslint`, `@types/node`, `@types/pg`, `@subframe7536/sqlite-wasm`), and so is every non-optional peer of a direct dependency (`@angular/compiler-cli`, `@angular-devkit/{architect,core,schematics}`, `@schematics/angular`, `@angular/cdk`, `ngxtension`, `@aiao/rxdb-plugin-graph`, `playwright-core`). `autoInstallPeers` is `false`; with it off the lockfile resolves to exactly the same packages. `react`, `react-dom`, `vue`, `three` and `@nx/react` were dropped: nothing here uses them.
  - `pnpm-workspace.yaml` keeps only overrides for transitive packages that are in this lockfile (security floors and version unification) plus the patched `typescript`; it no longer pins direct dependencies, so Dependabot bumps take effect. The rxdb-only `packageExtensions`, `peerDependencyRules` and `minimumReleaseAgeExclude` are gone. `blockExoticSubdeps: false` stays because `@aiao/rxdb-adapter-wa-sqlite` depends on `wa-sqlite` by URL.
  - `scripts/ci/rxdb-version.mjs` keeps the four rxdb-derived places in step, so an `@aiao/*` bump that skips the manual parts fails. Offline (its spec runs in the root `test` target): every `@aiao/*` dependency has one exact version, the `aiao-rxdb-tauri` tag in `Cargo.toml` / `Cargo.lock` and the `docker/sql` source version in `docker/README.md` match it, and the commit locked in `Cargo.lock`, recorded in `docker/README.md` and pinned by `requirements/external/rxdb-platform-stories.json` is the same. Online (`@aiao-media/product:rxdb-release-check` in the `desktop-native` job): `git ls-remote` confirms that tag `v<version>` on aiao-io/rxdb points at that commit; it fails when the tag cannot be read.
  - `.github/dependabot.yml` updates the pinned action SHAs, npm (grouped: `@aiao/*`, Angular, Nx toolchain, Cloudflare, Supabase, other minor/patch; `typescript` ignored because of its patch), the compose images and the Tauri crates (`aiao-rxdb-tauri` ignored: it follows the `@aiao/*` version).
  - `eslint.config.mjs`, `.prettierrc`, `nx.json` and the two retained `.github/actions` no longer carry rules or notes for other rxdb products.
- References into the old monorepo
  - `tsconfig.base.json` no longer maps `./packages/rxdb-*` and no longer sets `customConditions: ["@aiao/source"]`: the published packages still declare that monorepo-only export condition, which made `tsc` compile their `src/` instead of using `dist/*.d.ts`.
  - `apps/admin/vitest.config.mts` resolves `@aiao/*` from `node_modules`; it inlines `@aiao/rxdb-model` and `@visactor/vtable-editors` because the latter ships ESM under `es/` without `"type": "module"`. Admin imports model helpers from `@aiao/rxdb-model/headless`, which keeps VTable out of its initial bundle.
  - `apps/desktop/src-tauri` takes `aiao-rxdb-tauri` from `https://github.com/aiao-io/rxdb` at tag `v0.0.29`; `apps/desktop/rust-toolchain.toml` pins Rust 1.100.1, and CI runs `cargo fmt --check` plus `cargo check/test --locked`.
  - The RxDB server SQL is vendored byte for byte into `docker/sql/` from rxdb `v0.0.29` (`@aiao/rxdb-adapter-supabase` does not ship it); `docker/README.md` describes the update procedure.
- Requirements gate
  - `capabilities: [rxdb:US-XXX]` is checked against `requirements/external/rxdb-platform-stories.json`, a mirror of the rxdb platform story index pinned to `3e75ddd35` (regenerate with `node scripts/mirror-rxdb-platform-stories.mjs <rxdb checkout> <tag>`).
  - Links into aiao-io/rxdb (`blob`, `tree`, `raw`, `blame`, `commit`, `commits` pages and `raw.githubusercontent.com`) must be pinned to a full 40-character commit SHA, and relative links that leave this repository are rejected (a sibling `rxdb_ai` checkout is no longer accepted).
- CI
  - `ci.yml` holds every verification job and a `gate` job that needs all of them (see below). `main`: blocking format check (`pnpm format:check` runs the same `--all` check); lint, typecheck, test and build (including the requirements gate and script tests); the coverage gates `aiao-media:server-test` (every API node test, including `src/backend-rxdb`), `aiao-media-api:relay-coverage` and `aiao-media-api:credits-test`, each enforcing 80% lines, branches and functions; the Chromium e2e suites, offline update, multimodal generation with simulated providers, browser coverage, and the admin bundle / installation page checks on the release artifacts.
  - Also in `ci.yml`: the Tauri/Rust checks (`desktop-native`), the fixed-port local Supabase stack (`supabase`: product services, browser acceptance, database contracts, release dry-runs), and the self-provisioned Docker stacks (`isolated-stacks`: capability / backend RxDB / sync management acceptance, image storage acceptance, pgmq drills). Capability failures keep their Playwright trace, screenshots and error context under `apps/web-e2e/test-output/playwright/capability-*`, uploaded when that step fails.
  - The intermittent `capability-supabase-e2e` failure (1 of 4 CI executions: waiting for `/rest/v1/media_content_drafts` timed out) came from the test's login helper: when the login page itself is `/admin/users`, `waitForURL('**/admin/users')` returned before the login finished, and the next full navigation landed on the login form. The helper now waits for the stored admin session, and each config page waits for its sync round to settle (failing fast with the page's error text) before navigating on. A new test leaves a config page mid-sync and checks the next pages still sync.
  - The intermittent `local-first-e2e` failure in 首页图片过渡结束后弹窗不重播入场动画，图片位置保持不变 (1 CI execution: the image was 166 px off) came from the test taking its baseline position while `coffee.jpg` was still loading; the image got its real size before the second measurement. Holding that image until the dialog opens reproduces the exact CI values every time. The test now keeps that slow-image case on purpose and takes its baseline after the image has decoded; what it asserts (no replayed entrance animation, no move caused by the transition) is unchanged.
  - `aiao-media.yml` is the manual Cloudflare deploy only: it runs from `main`, calls `ci.yml` through `workflow_call` and deploys only after every job there (including `gate`) passed; the deploy itself is not part of `gate`. `scripts/release/deploy-local-first.mjs` refuses a real deployment when `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` are empty or the build has no account configuration; dry runs and `release-check` only report the missing account configuration.

Shared gates inherited from aiao-io/rxdb (same scripts and rules, scoped to this repository):

| Gate                                                        | Where                                                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PR title and every commit title follow Conventional Commits | `pr-title.yml`, job `pr-title` (`opened`, `edited`, `synchronize`, `reopened`) | `scripts/commit-lint.mjs --message="$PR_TITLE"` and `--range="$BASE_SHA..$HEAD_SHA"`; title and SHAs reach the shell only through `env`. All three merge methods are enabled and the squash title defaults to COMMIT_OR_PR_TITLE, so what lands on `main` can come from the PR title or from any commit in the PR; checking both does not depend on repository settings. Merge commits inside the branch are skipped. A colon must be followed by exactly one ASCII space (as nx's `ConventionalCommitRegex` expects). The only exception is GitHub's `Revert "…"` title; rxdb's `wip` / `Release` exceptions are for its local hooks, which this repository doesn't have. Types and scopes are in `scripts/commit-convention.mjs`. It is a separate workflow because it needs `edited`: adding `edited` to `ci.yml` and skipping the heavy jobs would publish a new `gate` result for the same SHA and could turn a red `gate` green. |
| Third-party actions pinned                                  | `ci.yml` `main`                                                                | `scripts/audit/workflow-action-pins.mjs` scans every workflow and composite action under `.github`: `owner/repo@<40-character commit SHA>`, `docker://` images only with `@sha256:<digest>`, local `./` actions exempt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Nx project graph loads                                      | `ci.yml` `main`                                                                | `pnpm exec nx show projects`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gate` aggregates every job                                 | `ci.yml` `gate`                                                                | `if: always()`, fails unless every job is `success` or `skipped`. `scripts/ci/workflow-gate.mjs` reads the job list with a YAML parser (comments, quoted keys and flow style can't hide a job) and fails closed on unparsable YAML; its spec fails when a job is missing from `needs` or from the result checks. All verification jobs live in `ci.yml` so a single `gate` covers them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| CodeQL                                                      | `codeql.yml`                                                                   | `actions`, `javascript-typescript` and `rust` with `build-mode: none` and `security-extended`. Rust is included because the Tauri commands in `apps/desktop/src-tauri/src/files.rs` read and write local files and open links on behalf of the web page. Not part of `gate`; results go to Security → Code scanning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Dependency review                                           | `dependency-review.yml`                                                        | Pull requests that change dependency manifests or lockfiles; fails on `high`. rxdb's GHSA exceptions all come from its Taro / mini-program chain and are not carried over. Not part of `gate`. Needs the Dependency graph (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Requirements templates                                      | `requirements-check`                                                           | The gate validates the four templates (story, epic, review, code-scanning): they exist, use this product's id placeholders, and the story template carries every field and section the gate checks. Relative links in the story and review templates are resolved from where copies go (`stories/<domain>/`, `reviews/<projectKey>/`). Templates are not counted as stories or epics.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Links into aiao-io/rxdb                                     | `requirements-check`                                                           | Every link into aiao-io/rxdb in `requirements/` and this README must pin a 40-character commit SHA listed in `requirements/external/rxdb-pinned-commits.json`. Only the commit is checked: CI has no rxdb checkout, so the linked path is not verified. Register the new release commit there when bumping `@aiao/*`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| PR and issue templates                                      | `.github/PULL_REQUEST_TEMPLATE.md`, `.github/ISSUE_TEMPLATE/`                  | Checklist uses this repository's Nx targets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Not carried over: rxdb's `audit:workspace-patches`. It guards published packages against relying on workspace-only patches, but nothing here is published (every `package.json` is `private`), and the only patch (`typescript@6.0.3`) fixes a compiler crash while reporting diagnostics; it does not change emitted code, so the deployed artifacts are unaffected.

Repository settings that a maintainer has to restore (the deploy cannot succeed until then; code cannot do this):

- `main` has no branch protection or ruleset yet, so `gate` and `pr-title` are not required checks: a pull request with red CI can still be merged. Protect `main` and require both `gate` (from `ci.yml`) and `pr-title` (from `pr-title.yml`).
- The Dependency graph is not enabled yet. Until it is, `dependency-review` fails on every pull request that changes dependencies, Dependabot's included; it is not part of `gate` and does not block merging.

- Repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (they exist on aiao-io/rxdb, not here).
- Repository (or `production` environment) variables `AIAO_SUPABASE_URL`, `AIAO_SUPABASE_ANON_KEY` and, if used, `AIAO_SUPABASE_STORAGE_URL`: without them the build has no account service and the deploy is refused.
- A `production` environment, ideally with a deployment branch policy that only allows `main` (and required reviewers if wanted). Without it GitHub creates an unprotected one on the first deploy.

Not run in CI, because they need a GUI or real device, credentials, or the production environment:

| Target                                                                                      | Reason                                                                                                                                                               |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aiao-media-desktop:desktop-local-install-test`                                             | Installs and launches the macOS app (asserts darwin/arm64).                                                                                                          |
| `aiao-media-desktop:desktop-package`                                                        | Builds and signs the macOS Apple Silicon installer; the Tauri release pipeline was not migrated (rxdb's `release-desktop.yml` only packaged rxdb's own demo apps).   |
| `aiao-media-e2e:desktop-ime-acceptance`                                                     | Drives a real desktop input method.                                                                                                                                  |
| `aiao-media-e2e:provider-acceptance`, `aiao-media-e2e:multimodal-provider-acceptance`       | Real provider credentials; may bill. Their checks and fixture runners do run.                                                                                        |
| `aiao-media-e2e:public-origin-smoke`                                                        | Runs against the production origin. Its fixture variant runs.                                                                                                        |
| `aiao-media-e2e:actual-release-update-live`, `aiao-media-e2e:actual-release-update-fixture` | Need two sealed production releases (with the production account config); `live` also switches the production static version. `actual-release-update-check` runs.    |
| `aiao-media:verify-self-hosted`, `aiao-media:verify-self-hosted-browser`                    | Run against a deployed self-hosted instance using its secrets (`tmp/self-hosted/.env`).                                                                              |
| `aiao-media-e2e:upgrade-e2e`                                                                | Needs the 0.0.26 build of the pre-incubation source repository as a baseline; that repository is private to another account, so CI would need a cross-account token. |
| `aiao-media:deploy`                                                                         | Cloudflare credentials; only the manual deploy in `aiao-media.yml` runs it, after all of `ci.yml`.                                                                   |

Covered under another name: `aiao-media:relay-test` and `aiao-media-api:relay-test`, `aiao-media-api:node-test` and `platform-relay-test` (all inside `aiao-media-api:script-test`); `aiao-media:platform-test` (= `aiao-media-api:test`, which also covers `backend-rxdb-test`); `aiao-media:server-typecheck` (= `aiao-media-api:typecheck`); `aiao-media:production-bundle-test` and `self-hosted-config-test` (inside `aiao-media:script-test`); `aiao-media:test-browser` (inside `aiao-media:coverage`); `aiao-media-api:operational-test` (same command as `pgmq-drill`); `aiao-media-e2e:image-mvp-e2e` and `aiao-media:smoke-production` (aggregate `local-first-e2e` and `release-check`); `aiao-media-e2e:library-e2e` (`library.spec.ts` alone on its own port, a subset of `local-first-e2e`); `aiao-media:backend-rxdb-local-test` (its two vitest integration specs run once in `backend-rxdb-supabase-e2e` against the isolated stack, its pgmq part is `pgmq-supabase-test`).
Not checks: dev servers and previews (`dev*`, `serve*`, `preview`), local stack lifecycle (`supabase-init/up/studio/logs/status/serve/down/migrate`, `supabase-dev`), one-off tools (`admin-membership`, `extract-i18n`, `prepare-self-hosted`, `desktop-icons`, `desktop-format`, `desktop-clean-macros`).

Still open:

- Product defect (present before the split, not fixed here): when the template detail dialog opens before its example image has arrived, the image jumps about 166 px once it loads. The dialog's `<img>` in `apps/web/src/app/local-image-mvp.html` reserves no size, although `apps/web/src/app/inspiration-feed.ts` already registers each example's dimensions (`coffee.jpg` is `[675, 1200]`) and the feed cards reserve them through `coverRatio`. Fix direction: give the dialog image the registered `width` / `height` (or an `aspect-ratio`) so its box is final before the bytes arrive.
- `pnpm peers check` reports one transitive warning inside the Nx toolchain (`@napi-rs/wasm-runtime` wants `@emnapi/core` `^1.7.1 || 2.0.0-beta.x`, `2.0.0-alpha.6` is installed); the same resolution was already in the lockfile before this branch and no direct dependency is involved.
- The published `@aiao/*` packages still declare the `@aiao/source` export condition pointing at `src/`; that is an rxdb packaging issue.
