# Aiao Media

Aiao Media: AI media creation platform (web, admin, API, desktop), self-hosted or on Cloudflare.

This repository is an [Nx](https://nx.dev) monorepo managed with pnpm, split out of
[aiao-io/rxdb](https://github.com/aiao-io/rxdb) at `2d0224ad2` (main plus the open PRs
#273 #275 #285 #286 #287 #288). Directory layout is unchanged from the original monorepo so that
relative paths keep working:

- `aiao-media`
- `requirements/application-governance.md`

## Getting started

```bash
nvm use            # Node 26 (.nvmrc)
pnpm install
pnpm nx graph      # project graph
pnpm nx run-many -t lint test build
```

## Status after the split

The code was moved as-is; fixing the build in the new home is a follow-up.

- `@aiao/*` packages that stayed in aiao-io/rxdb are consumed from npm at `0.0.28`:
  `@aiao/rxdb`, `@aiao/rxdb-angular`, `@aiao/rxdb-devtools`, `@aiao/rxdb-adapter-sqlite-wasm`, `@aiao/rxdb-adapter-tauri`, `@aiao/rxdb-adapter-pglite`, `@aiao/rxdb-adapter-supabase`, `@aiao/rxdb-adapter-wa-sqlite`, `@aiao/rxdb-model`, `@aiao/rxdb-model-angular`, `@aiao/rxdb-plugin-history`, `@aiao/rxdb-plugin-querycache`, `@aiao/rxdb-plugin-storage`, `@aiao/rxdb-plugin-sync`, `@aiao/rxdb-plugin-working-tree`, `@aiao/utils`.
  The moved code was written against rxdb main, so APIs newer than 0.0.28 will not resolve yet.
- Not published to npm yet (imports currently unresolved): `@aiao/rxdb-i18n`, `@aiao/rxdb-i18n-angular`, `@aiao/rxdb-admin`, `@aiao/rxdb-admin-angular`.
- Root scripts copied from rxdb: scripts/ci/test-prereq-tasks.mjs
- aiao-media/apps/web/project.json: dropped implicitDependencies rxdb, rxdb-adapter-wa-sqlite, rxdb-plugin-storage
