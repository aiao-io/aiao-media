import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';
import { capabilityApiUrl } from '../supabase/supabase-local.mjs';

const root = new URL('../../', import.meta.url);
const workflow = parse(await readFile(new URL('.github/workflows/aiao-media.yml', root), 'utf8'));

/**
 * 起固定端口 Docker 栈的 job：依赖下载会发起大量出站连接，内核可能把这些端口分给它们当临时端口，
 * 所以必须在 setup-workspace 之前，把对应 ports.env 里的端口追加进 ip_local_reserved_ports。
 */
const stacks = {
  supabase: 'infra/supabase/ports.env',
  'isolated-stacks': 'infra/supabase/capability-ports.env'
};

for (const [job, portsFile] of Object.entries(stacks)) {
  test(`${job} 在下载依赖前为 ${portsFile} 预留固定端口，并保留 runner 原有预留`, () => {
    const steps = workflow.jobs[job].steps;
    const setup = steps.findIndex(step => step.uses === './.github/actions/setup-workspace');
    const reserve = steps.findIndex(step => /ip_local_reserved_ports/.test(step.run ?? ''));
    assert.ok(reserve >= 0 && setup > reserve, `${job}: reserve ports before setup-workspace`);
    const script = steps[reserve].run;
    assert.ok(script.includes(portsFile), script);
    assert.match(script, /sysctl -n net\.ipv4\.ip_local_reserved_ports/);
    assert.match(script, /sysctl -w "net\.ipv4\.ip_local_reserved_ports=\$\{reserved:\+\$reserved,\}\$ports"/);
  });
}

test('capability 验收栈的端口只来自 infra/supabase/capability-ports.env', async () => {
  const ports = await readFile(new URL('infra/supabase/capability-ports.env', root), 'utf8');
  const apiPort = /^API_PORT=(\d+)$/m.exec(ports)?.[1];
  assert.ok(apiPort);
  assert.equal(capabilityApiUrl(), `http://127.0.0.1:${apiPort}`);
  // 启动栈的脚本复制这份文件；守卫「必须是隔离栈」的各处从同一份文件读出地址，而不是各写一个端口号。
  const launcher = await readFile(new URL('apps/web-e2e/scripts/capability-supabase.mjs', root), 'utf8');
  assert.match(launcher, /capability-ports\.env/);
  for (const file of [
    'apps/web-e2e/scripts/capability-supabase.mjs',
    'apps/web-e2e/src/product-local.spec.mts',
    'apps/web-e2e/src/capability-fixture.mts',
    'apps/web-e2e/scripts/backend-rxdb-process.mjs',
    'apps/api/src/backend-rxdb/local-test-environment.ts'
  ]) {
    const text = await readFile(new URL(file, root), 'utf8');
    assert.doesNotMatch(text, /API_PORT=\d+|127\.0\.0\.1:5532\d/, file);
    if (!file.endsWith('capability-supabase.mjs')) assert.match(text, /capabilityApiUrl\(\)/, file);
  }
});
