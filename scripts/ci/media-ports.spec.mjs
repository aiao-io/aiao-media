import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(await readFile(new URL('../../.github/workflows/aiao-media.yml', import.meta.url), 'utf8'));

/**
 * 起固定端口 Docker 栈的 job：依赖下载会发起大量出站连接，内核可能把这些端口分给它们当临时端口，
 * 所以必须在 setup-workspace 之前，把对应 ports.env 里的端口追加进 ip_local_reserved_ports。
 */
const stacks = {
  supabase: 'infra/supabase/ports.env',
  'isolated-stacks': 'apps/web-e2e/capability-ports.env'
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

test('capability 验收栈的端口只来自 apps/web-e2e/capability-ports.env', async () => {
  const script = await readFile(new URL('../../apps/web-e2e/scripts/capability-supabase.mjs', import.meta.url), 'utf8');
  assert.match(script, /capability-ports\.env/);
  assert.doesNotMatch(script, /API_PORT=\d+/);
});
