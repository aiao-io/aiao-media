import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';

const workspace = resolve(import.meta.dirname, '../..');
const supervisor = resolve(import.meta.dirname, 'supervise.mjs');
const longRunning = [
  ['apps/web/project.json', 'dev'],
  ['apps/web/project.json', 'supabase-dev'],
  ['apps/api/project.json', 'dev'],
  ['apps/workbench/project.json', 'dev']
];

function unsupervised(projects) {
  return longRunning
    .filter(([file, name]) => {
      const { cwd, command } = projects[file].targets[name].options;
      return resolve(workspace, cwd, command.split(' ')[1]) !== supervisor;
    })
    .map(([file, name]) => `${file}:${name}`);
}

test('every long-running command of the dev chain is started through the supervisor', async () => {
  const projects = {};
  for (const [file] of longRunning) projects[file] = JSON.parse(await readFile(resolve(workspace, file), 'utf8'));
  assert.deepEqual(unsupervised(projects), []);
});

test('a long-running command that bypasses the supervisor is reported', () => {
  const target = (cwd, command) => ({
    targets: { dev: { options: { cwd, command } }, 'supabase-dev': { options: { cwd, command } } }
  });
  const projects = {
    'apps/web/project.json': target('.', 'node scripts/dev/supervise.mjs node scripts/dev/open-dashboard.mjs'),
    'apps/api/project.json': target('apps/api', 'pnpm exec wrangler dev --port 8787'),
    'apps/workbench/project.json': target('apps/workbench', 'node ../../scripts/dev/supervise.mjs node dist/server.mjs')
  };
  assert.deepEqual(unsupervised(projects), ['apps/api/project.json:dev']);
});
