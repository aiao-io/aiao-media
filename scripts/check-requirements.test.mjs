import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditRequirements, pinnedCommitRegistryPath } from './check-requirements.mjs';

const statusSymbol = {
  Done: '✅',
  'In Progress': '🚧',
  'In Review': '👀',
  Backlog: '⬜',
  Blocked: '🚫'
};
const story = (id, status, dependsOn = [], ac = status === 'Done' ? '✅' : '⬜') => `---
id: ${id}
title: 测试故事
status: ${status}
priority: High
epic: epic-001-test
created: 2026-09-26
updated: 2026-10-01
dependsOn: [${dependsOn.join(', ')}]
tags: [test]
---
# 用户故事：测试
## 作为/我想要/以便
作为用户，我想要可靠行为。
## 范围边界
### In Scope
- 本机功能。
### Out of Scope
- 公网能力。
## 验收标准
| # | 前置条件 | 操作 | 预期结果 | 状态 |
| --- | --- | --- | --- | --- |
| 1 | 独立测试目录 | 读写 | 可重复核对 | ${ac} |
## 技术笔记
真实验收仍需对应证据，本检查不建立证据。
## 实现文件
- [source](../../../source.mjs)
## References
- [约定](../../CONVENTIONS.md)
`;
const epic = records => {
  const status =
    records.every(([, state]) => state === 'Done') ? 'Done'
    : records.every(([, state]) => state === 'Backlog') ? 'Backlog'
    : 'In Progress';
  return `---
id: epic-001-test
status: ${status}
---
# 测试 Epic
## 目标
${records.map(([id, state]) => `- [${state === 'Done' ? 'x' : ' '}] [${id}](../stories/test/${id}-test.md)`).join('\n')}
## 故事
${records.map(([id]) => `- [${id} 标题](../stories/test/${id}-test.md)`).join('\n')}
`;
};
const overview = records => `# 状态概览
| 状态 | 数量 | 说明 |
| --- | ---: | --- |
${Object.entries(statusSymbol)
  .map(
    ([state, symbol]) =>
      `| ${symbol} ${state} | ${records.filter(([, status]) => status === state).length} | 自动派生 |`
  )
  .join('\n')}
| **合计** | **${records.length}** | 不含模板 |
${records.map(([id, state]) => `- ${statusSymbol[state]} [${id} 标题](stories/test/${id}-test.md)`).join('\n')}
`;
async function fixture(
  t,
  records = [
    ['US-001', 'Done'],
    ['US-002', 'In Progress']
  ]
) {
  const parent = await mkdtemp(join(tmpdir(), 'aiao-requirements-audit-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  const put = async (path, text) => {
    const destination = join(root, path);
    await mkdir(join(destination, '..'), { recursive: true });
    await writeFile(destination, text);
  };
  await put('source.mjs', 'export const tested = true;\n');
  await put('README.md', '[需求](requirements/status-overview.md)\n');
  await put('requirements/CONVENTIONS.md', '# 写作约定\n');
  await put('requirements/epics/epic-001-test.md', epic(records));
  await put('requirements/status-overview.md', overview(records));
  for (const [id, status, dependencies = []] of records)
    await put(`requirements/stories/test/${id}-test.md`, story(id, status, dependencies));
  const change = async (path, from, to) => put(path, (await readFile(join(root, path), 'utf8')).replace(from, to));
  return { parent, root, put, change, run: () => auditRequirements(root) };
}
const has = (report, message) =>
  assert.ok(
    report.errors.some(error => error.includes(message)),
    JSON.stringify(report)
  );

test('audits a valid tree without changing any source or status', async t => {
  const f = await fixture(t);
  const path = 'requirements/stories/test/US-001-test.md';
  const before = await readFile(join(f.root, path));
  const report = await f.run();
  assert.deepEqual(report.errors, []);
  assert.equal(report.total, 2);
  assert.deepEqual(report.storyCounts, {
    Done: 1,
    'In Progress': 1,
    'In Review': 0,
    Backlog: 0,
    Blocked: 0
  });
  assert.equal(report.linksChecked, 11);
  assert.deepEqual(await readFile(join(f.root, path)), before);
});

test('rejects malformed YAML, duplicate keys and YAML aliases', async t => {
  const f = await fixture(t);
  const path = 'requirements/stories/test/US-001-test.md';
  for (const yaml of ['id: [broken', 'id: US-001\nid: US-002', 'id: &id US-001\ntitle: *id']) {
    await f.put(path, `---\n${yaml}\n---\n# 无效\n`);
    has(await f.run(), 'Invalid YAML frontmatter');
  }
});

test('rejects duplicate ids, unknown status and invalid dates', async t => {
  const f = await fixture(t);
  const path = 'requirements/stories/test/US-002-test.md';
  await f.change(path, 'id: US-002', 'id: US-001');
  has(await f.run(), 'Duplicate id US-001');
  await f.put(path, story('US-002', 'Finished'));
  has(await f.run(), 'Unknown status');
  await f.put(path, story('US-002', 'In Progress').replace('2026-10-01', '2026-02-30'));
  has(await f.run(), 'Invalid or reversed');
  await f.put(path, story('US-002', 'In Progress').replace('2026-10-01', '2026-01-01'));
  has(await f.run(), 'Invalid or reversed');
});

test('detects missing, duplicate and cyclic hard dependencies', async t => {
  const f = await fixture(t);
  await f.put('requirements/stories/test/US-002-test.md', story('US-002', 'In Progress', ['US-999']));
  has(await f.run(), 'Missing hard dependency US-999');
  await f.put('requirements/stories/test/US-002-test.md', story('US-002', 'In Progress', ['US-001', 'US-001']));
  has(await f.run(), 'unique array');
  await f.put('requirements/stories/test/US-002-test.md', story('US-002', 'In Progress', ['US-001']));
  await f.put('requirements/stories/test/US-001-test.md', story('US-001', 'In Progress', ['US-002']));
  has(await f.run(), 'Dependency cycle');
});

test('never closes a Done story with pending AC or an unfinished dependency', async t => {
  const f = await fixture(t);
  const path = 'requirements/stories/test/US-001-test.md';
  await f.put(path, story('US-001', 'Done', ['US-002'], '⚠️'));
  const report = await f.run();
  has(report, 'unpassed acceptance criterion');
  has(report, 'Done story depends on unfinished US-002');
});

test('requires complete scope/sections, sequential AC and no passed Backlog AC', async t => {
  const f = await fixture(t);
  const path = 'requirements/stories/test/US-002-test.md';
  await f.put(
    path,
    story('US-002', 'Backlog', [], '✅')
      .replace('## 技术笔记', '## 随笔')
      .replace('### Out of Scope', '### 后续范围')
      .replace('| 1 |', '| 2 |')
  );
  const report = await f.run();
  has(report, 'Missing section 技术笔记');
  has(report, 'Missing In Scope / Out of Scope');
  has(report, 'Invalid acceptance criterion');
  has(report, 'Backlog story has a passed');
});

test('derives Epic status, story index and goal checkboxes instead of accepting stale views', async t => {
  const f = await fixture(t);
  const path = 'requirements/epics/epic-001-test.md';
  await f.change(path, 'status: In Progress', 'status: Done');
  await f.change(path, '- [ ]', '- [x]');
  await f.change(path, '- [US-002 标题](../stories/test/US-002-test.md)', '');
  const report = await f.run();
  has(report, 'Derived epic status must be In Progress');
  has(report, 'checkbox disagrees');
  has(report, 'Missing story index entry US-002');
});

test('derives Backlog/Done epics and rejects missing epic membership', async t => {
  for (const status of ['Backlog', 'Done']) {
    const f = await fixture(t, [
      ['US-001', status],
      ['US-002', status]
    ]);
    assert.deepEqual((await f.run()).errors, []);
    await f.change('requirements/stories/test/US-002-test.md', 'epic: epic-001-test', 'epic: epic-999-missing');
    has(await f.run(), 'Missing epic epic-999-missing');
  }
});

test('validates overview counts, symbols, paths, missing and duplicate entries', async t => {
  const f = await fixture(t);
  const path = 'requirements/status-overview.md';
  await f.change(path, '| ✅ Done | 1 |', '| ✅ Done | 2 |');
  await f.change(path, '**2**', '**3**');
  await f.change(path, '- 🚧 [US-002', '- ✅ [US-002');
  const report = await f.run();
  has(report, 'Count for Done');
  has(report, 'Total disagrees');
  has(report, 'Story index entry US-002 disagrees');
  await f.put(path, `${overview([['US-001', 'Done']])}\n- ✅ [US-001 标题](stories/test/US-001-test.md)\n`);
  const incomplete = await f.run();
  has(incomplete, 'Duplicate story index entry US-001');
  has(incomplete, 'Missing story index entry US-002');
});

test('checks inline/reference links and Unicode/duplicate anchors, excluding literal fenced examples', async t => {
  const f = await fixture(t);
  await f.put('requirements/anchors.md', '# 中文 标题\n## 同名\n## 同名\n');
  await f.put(
    'requirements/links.md',
    '[中文](anchors.md#%E4%B8%AD%E6%96%87-%E6%A0%87%E9%A2%98)\n[第二次](anchors.md#同名-1)\n[引用][source]\n[source]: ../source.mjs\n```markdown\n[示例](not-real.md)\n```\n~~~\n[示例](also-not-real.md)\n~~~\n[外部](https://example.invalid/no-network)\n'
  );
  const valid = await f.run();
  assert.deepEqual(valid.errors, []);
  assert.equal(valid.anchorsChecked, 2);
  await f.put('requirements/links.md', '[丢失](missing.md)\n[坏锚点](anchors.md#missing)\n[错误编码](%FF.md)\n');
  const broken = await f.run();
  has(broken, 'Broken local link missing.md');
  has(broken, 'Missing Markdown anchor');
  has(broken, 'Malformed local link');
});

test('skips only template placeholder links, not real template links or concrete stories', async t => {
  const f = await fixture(t);
  await f.put(
    'requirements/stories/story.template.md',
    '---\nid: US-XXX\nstatus: Backlog\n---\n[例](../../../对应文件)\n[实际](../../CONVENTIONS.md)\n'
  );
  await f.put('requirements/epics/epic.template.md', '[示例](../stories/domain/US-XXX-name.md)\n');
  const valid = await f.run();
  assert.deepEqual(valid.errors, []);
  assert.equal(valid.total, 2);
  await f.change('requirements/stories/story.template.md', '../../CONVENTIONS.md', '../../missing.md');
  has(await f.run(), 'Broken local link ../../missing.md');
  await f.put(
    'requirements/stories/test/US-002-test.md',
    `${story('US-002', 'In Progress')}\n[不是占位](US-XXX-missing.md)\n`
  );
  has(await f.run(), 'Broken local link US-XXX-missing.md');
});

test('rejects relative links that leave the repository, even into a present sibling checkout', async t => {
  const f = await fixture(t);
  await mkdir(join(f.parent, 'rxdb_ai/requirements'), { recursive: true });
  await writeFile(join(f.parent, 'rxdb_ai/requirements/README.md'), '# 同级检出\n');
  await f.put('requirements/upstream.md', '[同级](../../rxdb_ai/requirements/README.md)\n[越界](../../outside.md)\n');
  const report = await f.run();
  has(report, 'leaves the repository: ../../rxdb_ai/requirements/README.md');
  has(report, 'leaves the repository: ../../outside.md');
  assert.equal('skippedUpstreamLinks' in report, false);
});

test('requires links into aiao-io/rxdb to pin a full commit SHA', async t => {
  const f = await fixture(t);
  const sha = '3e75ddd35af44a056dc4794555642fde17c15e35';
  await f.put(
    pinnedCommitRegistryPath,
    JSON.stringify([{ repository: 'aiao-io/rxdb', commit: sha, source: 'v0.0.29' }])
  );
  await f.put(
    'requirements/pinned.md',
    [
      `[固定](https://github.com/aiao-io/rxdb/blob/${sha}/README.md)`,
      `[目录](https://github.com/aiao-io/rxdb/tree/${sha}/docker/sql)`,
      '[仓库](https://github.com/aiao-io/rxdb)',
      '[分支](https://github.com/aiao-io/rxdb/blob/main/README.md)',
      '[短提交](https://github.com/aiao-io/rxdb/blob/6a11934e/docker/sql/01-rxdb-system-tables.sql#L1)',
      '[标签](https://github.com/aiao-io/rxdb/tree/v0.0.29/docker/sql)',
      `[原文](https://raw.githubusercontent.com/aiao-io/rxdb/${sha}/docker/sql/01-rxdb-system-tables.sql)`,
      '[原文浮动](https://raw.githubusercontent.com/aiao-io/rxdb/main/docker/sql/01-rxdb-system-tables.sql)',
      '[原文引用](https://raw.githubusercontent.com/aiao-io/rxdb/refs/heads/main/README.md)',
      `[提交](https://github.com/aiao-io/rxdb/commit/${sha})`,
      '[短提交页](https://github.com/aiao-io/rxdb/commit/3e75ddd35)',
      '[追溯](https://github.com/aiao-io/rxdb/blame/main/README.md)',
      '[历史](https://github.com/aiao-io/rxdb/commits/main/README.md)',
      '[大小写](https://GitHub.com/aiao-io/RxDB/blob/main/README.md)'
    ].join('\n') + '\n'
  );
  const report = await f.run();
  const unpinned = report.errors.filter(error => error.includes('must pin a full commit SHA'));
  assert.equal(unpinned.length, 7, JSON.stringify(report));
  has(report, 'blob/main/README.md');
  has(report, 'blob/6a11934e/');
  has(report, 'tree/v0.0.29/');
  has(report, 'raw.githubusercontent.com/aiao-io/rxdb/main/');
  has(report, 'raw.githubusercontent.com/aiao-io/rxdb/refs/heads/main/');
  has(report, 'blame/main/');
  has(report, 'GitHub.com/aiao-io/RxDB/blob/main/');
  const unsupported = report.errors.filter(error => error.includes('not a pinned file reference'));
  assert.equal(unsupported.length, 2, JSON.stringify(report));
  has(report, 'commit/3e75ddd35.');
  has(report, 'commits/main/');
  assert.ok(!report.errors.some(error => error.includes('unregistered')), JSON.stringify(report));
});

// 钉 SHA 门禁（P）：不模拟 GitHub 渲染，在原文上找出每一处 rxdb 主机加 /aiao-io/rxdb，逐处判定，判不了就报错。
// 预处理（逐行）：解码 HTML 实体、`\` 换成 `/`、`%XX` 里的字母数字与 `-._~` 解码回原字符；报错显示原文片段与行号。
const pSha = '3e75ddd35af44a056dc4794555642fde17c15e35';
const pPull = 'https://github.com/aiao-io/rxdb/pull/275';
const pMain = name => `https://github.com/aiao-io/rxdb/blob/main/${name}`;
async function pinFixture(t, text, path = 'requirements/links.md') {
  const f = await fixture(t);
  await f.put(
    pinnedCommitRegistryPath,
    JSON.stringify([{ repository: 'aiao-io/rxdb', commit: pSha, source: 'v0.0.29' }])
  );
  await f.put(path, `${text}\n`);
  return f.run();
}
const kinds = {
  unpinned: 'must pin a full commit SHA',
  unregistered: 'pins an unregistered commit',
  dot: 'has a "." or ".." path segment',
  unsupported: 'is not a pinned file reference or an allowed page'
};
/** 报错的「文件:行号」、类别与原文片段。 */
const found = report =>
  report.errors.map(error => {
    const [, at, message] = /^(.+?:\d+): (.*)$/.exec(error) ?? [];
    const kind = Object.entries(kinds).find(([, text]) => message?.includes(text))?.[0];
    const snippet = /: (.*?)\. (?:Pin|Register|Write|Link)/.exec(message ?? '')?.[1];
    return { at, kind, snippet };
  });

test('报错给出文件:行号、类别、原文片段与修正提示', async t => {
  const report = await pinFixture(t, ['# 标题', '', `[x](${pMain('a.md')})`].join('\n'));
  assert.equal(report.errors.length, 1, JSON.stringify(report));
  assert.ok(
    report.errors[0].startsWith(
      'requirements/links.md:3: Link into aiao-io/rxdb must pin a full commit SHA: https://github.com/aiao-io/rxdb/blob/main/a.md. Pin '
    ),
    report.errors[0]
  );
  assert.ok(report.errors[0].includes('pinned-commits.json'), report.errors[0]);
});

// 各轮审查列出的漏判写法：每一处都要单独报出来。
const unpinnedForms = {
  行内链接: `[x](${pMain('a.md')})`,
  引用式定义: `[r]: ${pMain('a.md')}`,
  尖括号自动链接: `<${pMain('a.md')}>`,
  '裸 URL': `见 ${pMain('a.md')} 。`,
  '裸 URL 后紧跟中文': `见 ${pMain('a.md')}，后续`,
  'raw.githubusercontent.com': 'https://raw.githubusercontent.com/aiao-io/rxdb/main/a.md',
  大小写变体: '[x](https://GitHub.com/Aiao-io/RxDB/blob/main/a.md)',
  'www 主机': 'www.github.com/aiao-io/rxdb/blob/main/a.md',
  没有协议: '见 github.com/aiao-io/rxdb/blob/main/a.md',
  'http 协议': '[x](http://github.com/aiao-io/rxdb/raw/main/a.md)',
  协议相对: '[x](//github.com/aiao-io/rxdb/blob/main/a.md)',
  协议相对的引用式定义: '[r]: //raw.githubusercontent.com/aiao-io/rxdb/main/a.md',
  '不带路径的 tree/<ref>': '[x](https://github.com/aiao-io/rxdb/tree/main)',
  'blame 页': '[x](https://github.com/aiao-io/rxdb/blame/main/a.md)',
  图片: `![徽章](${pMain('badge.svg')})`,
  代码块: '```text\n' + pMain('a.md') + '\n```',
  行内代码: '`' + pMain('a.md') + '`',
  下划线强调: `_${pMain('a.md')}_`,
  'foo_ 前缀': `foo_${pMain('a.md')}`,
  未闭合的方括号: `[见 ${pMain('a.md')}`,
  'HTML 块里的裸 URL': `<details>\n<summary>x</summary>\n\n${pMain('a.md')}\n</details>`,
  'td 里的裸 URL': `<table><tr><td>${pMain('a.md')}</td></tr></table>`,
  '实体编码的 h': `<a href="&#104;ttps://github.com/aiao-io/rxdb/blob/main/a.md">x</a>`,
  实体编码的斜杠: '<a href="https:&#47;&#47;github.com&#47;aiao-io&#47;rxdb&#47;blob&#47;main&#47;a.md">x</a>',
  命名实体的斜杠: '<a href="https:&sol;&sol;github&period;com&sol;aiao-io&sol;rxdb&sol;blob&sol;main&sol;a.md">x</a>',
  十六进制实体: '<a href="https://github.com/aiao-io/rxdb/&#x62;lob/main/a.md">x</a>',
  'href 开头带空白': `<a href="  ${pMain('a.md')}">x</a>`,
  反斜杠代替斜杠: 'https:\\\\github.com\\aiao-io\\rxdb\\blob\\main\\a.md',
  '百分号编码的 owner': 'https://github.com/%61iao-io/rxdb/blob/main/a.md',
  百分号编码的仓库名与分类段: 'https://github.com/aiao-io/%72xdb/%62lob/main/a.md',
  frontmatter: `---\npr: ${pMain('a.md')}\n---\n# 正文`,
  'YAML 单引号列表': `---\nrefs: ['${pPull}','${pMain('a.md')}']\n---`
};
for (const [form, text] of Object.entries(unpinnedForms)) {
  test(`未钉 SHA 的文件引用（${form}）被报出来`, async t => {
    const report = await pinFixture(t, text);
    assert.deepEqual(
      found(report).map(item => item.kind),
      ['unpinned'],
      JSON.stringify(report)
    );
  });
}

test('srcset 里的每个 URL 各报一次', async t => {
  const report = await pinFixture(
    t,
    '<img srcset="https://github.com/aiao-io/rxdb/raw/main/a.png 1x, https://github.com/aiao-io/rxdb/raw/main/b.png 2x">'
  );
  assert.deepEqual(
    found(report).map(item => item.snippet),
    ['https://github.com/aiao-io/rxdb/raw/main/a.png', 'https://github.com/aiao-io/rxdb/raw/main/b.png']
  );
});

test('相邻的链接、徽章、图片、一行多个 URL 逐处判定，第二个没钉 SHA 也报出来', async t => {
  const second = pMain('b.md');
  const pinned = `https://github.com/aiao-io/rxdb/blob/${pSha}/a.md`;
  const cases = [
    `[a](${pinned})[b](${second})`,
    `[a](${pinned}),[b](${second})`,
    `[a](${pinned})/[b](${second})`,
    `[a](${pinned});[b](${second})`,
    `(${pinned}),(${second})`,
    `**[a](${pinned})[b](${second})**`,
    `[![a](https://img.shields.io/a)](${pinned})[![b](https://img.shields.io/b)](${second})`,
    `![a](${pinned})![b](${second})`,
    `[a](${pPull}) [b](${pinned}) [c](${second})`,
    `${pinned}，${second}`,
    `https://github.com/aiao-io/rxdb[x](${second})`,
    "const refs = ['" + pinned + "','" + second + "'];"
  ];
  const report = await pinFixture(t, cases.join('\n'));
  assert.deepEqual(
    found(report).map(item => `${item.at} ${item.kind} ${item.snippet}`),
    cases.map((_, index) => `requirements/links.md:${index + 1} unpinned ${second}`)
  );
});

test('`;` 是路径字符：分号连着的两个 URL，前一个读成无法识别，后一个照样单独判定', async t => {
  const report = await pinFixture(t, `${pPull};${pMain('b.md')}`);
  assert.deepEqual(
    found(report).map(item => item.kind),
    ['unsupported', 'unpinned']
  );
});

test('合法写法不误报：钉了登记 SHA 的文件、仓库根、放行页面、相邻的 pull 链接', async t => {
  const report = await pinFixture(
    t,
    [
      `[a](https://github.com/aiao-io/rxdb/blob/${pSha}/docs/a_(b).md)`,
      `https://raw.githubusercontent.com/aiao-io/rxdb/${pSha}/a.md`,
      `https://github.com/aiao-io/rxdb/tree/${pSha}`,
      `[中文](https://github.com/aiao-io/rxdb/blob/${pSha}/docs/%E4%B8%AD%E6%96%87.md)`,
      '[仓库](https://github.com/aiao-io/rxdb)',
      'https://github.com/aiao-io/rxdb/',
      'https://github.com/aiao-io/rxdb#readme',
      'github.com/aiao-io/rxdb?tab=readme',
      `[a](${pPull})[b](https://github.com/aiao-io/rxdb/pull/276)`,
      `${pPull}/files`,
      `${pPull}/commits/${pSha}`,
      `${pPull}#discussion_r1`,
      '<https://github.com/aiao-io/rxdb/issues/12>',
      `https://github.com/aiao-io/rxdb/commit/${pSha}`,
      'https://github.com/aiao-io/rxdb/actions/runs/40071',
      '---',
      `pr: ${pPull}`
    ].join('\n')
  );
  assert.deepEqual(report.errors, []);
});

test('没有路径段就是仓库根，两种主机都放行', async t => {
  const report = await pinFixture(
    t,
    [
      '文档里提到 `github.com/aiao-io/rxdb` 与 `raw.githubusercontent.com/aiao-io/rxdb` 两个主机。',
      'https://raw.githubusercontent.com/aiao-io/rxdb',
      'https://raw.githubusercontent.com/aiao-io/rxdb/ 之后',
      'raw.githubusercontent.com/aiao-io/rxdb#x'
    ].join('\n')
  );
  assert.deepEqual(report.errors, []);
});

// P 补充（bom#3 审查，GitHub 实测能打开）：owner、repo 之间可以有多个斜杠，连续的空段折叠；
// 段一直读到边界字符（`/`、空白、`?`、`#`、`< > " ' ` ( ) [ ] { } |`），段里可以有非 ASCII 字符和 `%`，判定前逐段百分号解码。
test('host、owner、repo 之间多个斜杠也识别', async t => {
  const report = await pinFixture(
    t,
    ['https://github.com//aiao-io//rxdb/tree/main', 'https://raw.githubusercontent.com/aiao-io///rxdb/main/a.md'].join(
      '\n'
    )
  );
  assert.deepEqual(
    found(report).map(item => item.kind),
    ['unpinned', 'unpinned']
  );
});

test('连续的空段折叠：rxdb//blob/main 按 blob/main 判定', async t => {
  const report = await pinFixture(
    t,
    [`https://github.com/aiao-io/rxdb//blob/main/a.md`, `https://github.com/aiao-io/rxdb/blob//${pSha}//a.md`].join(
      '\n'
    )
  );
  assert.deepEqual(
    found(report).map(item => item.kind),
    ['unpinned']
  );
});

test('段里的非 ASCII 字符不截断：后面的点段照样报出来', async t => {
  assert.deepEqual(
    found(await pinFixture(t, `${pPull}中/../../blob/main/a.md`)).map(item => item.kind),
    ['dot']
  );
});

test('pull/275 后紧跟中文：第 2 段不是纯数字，报「无法识别」并提示加空格', async t => {
  const report = await pinFixture(
    t,
    [`${pPull}，已合并`, `https://github.com/aiao-io/rxdb/tree/${pSha}，里面有实现`].join('\n')
  );
  assert.deepEqual(
    found(report).map(item => `${item.kind} ${item.snippet}`),
    [`unsupported ${pPull}，已合并`, `unpinned https://github.com/aiao-io/rxdb/tree/${pSha}，里面有实现`]
  );
  assert.ok(report.errors[0].includes('add a space after the URL'), report.errors[0]);
});

test('判定前逐段百分号解码', async t => {
  const report = await pinFixture(
    t,
    [
      'https://github.com/aiao-io/rxdb/pull/%E4%B8%AD',
      `https://github.com/aiao-io/rxdb/pull/275%2F..%2F..%2Fblob/main/a.md`,
      'https://github.com/aiao-io/rxdb/pull/27%35'
    ].join('\n')
  );
  assert.deepEqual(
    found(report).map(item => item.kind),
    ['unsupported', 'unsupported']
  );
});

test('别的仓库与别的主机不误扫', async t => {
  const report = await pinFixture(
    t,
    [
      'https://github.com/aiao-io/rxdb-test/blob/main/a.md',
      'https://github.com/aiao-io/rxdb-admin-template/blob/main/a.md',
      'https://github.com/aiao-io/rxdb.git',
      'https://notgithub.com/aiao-io/rxdb/blob/main/a.md',
      'https://github.com.evil.example/aiao-io/rxdb/blob/main/a.md',
      'https://example.com/github.com/aiao-io/rxdb-x/blob/main/a.md',
      'https://github.com/aiao-io/aiao-media/blob/main/a.md',
      'https://gist.github.com/aiao-io/rxdb/blob/main/a.md'
    ].join('\n')
  );
  assert.deepEqual(report.errors, []);
});

// 点段伪装：`..`、`%2e%2e` 让放行页面或钉了 SHA 的文件实际指向未钉提交的文件；出现在任何一段都报错。
for (const url of [
  `${pPull}/../../blob/main/a.md`,
  `${pPull}/%2e%2e/%2e%2e/blob/main/a.md`,
  'https://github.com/aiao-io/rxdb/actions/runs/1/../../../blob/main/a.md',
  'https://github.com/aiao-io/rxdb/issues/9/../../tree/main',
  `https://github.com/aiao-io/rxdb/blob/${pSha}/a/b/../../../../blob/main/c.md`,
  `https://github.com/aiao-io/rxdb/./blob/main/a.md`,
  `https://github.com/aiao-io/rxdb\\pull\\275\\..\\..\\blob\\main\\a.md`
]) {
  test(`点段伪装报错：${url}`, async t => {
    assert.deepEqual(
      found(await pinFixture(t, url)).map(item => item.kind),
      ['dot']
    );
  });
}

// 放行页面限定段数，子页按白名单；后面再跟别的路径一律「无法识别」。
for (const url of [
  `${pPull}/blob/main/a.md`,
  `${pPull}/files/extra`,
  `${pPull}/commits/main`,
  'https://github.com/aiao-io/rxdb/issues/9/comments',
  'https://github.com/aiao-io/rxdb/actions/runs/1/blob/main/a.md',
  `https://github.com/aiao-io/rxdb/commit/${pSha}/a.md`,
  'https://github.com/aiao-io/rxdb/commit/3e75ddd35',
  'https://github.com/aiao-io/rxdb/commits/main',
  'https://github.com/aiao-io/rxdb/pull/abc',
  'https://github.com/aiao-io/rxdb/compare/main...dev',
  'https://github.com/aiao-io/rxdb/blob%2Fmain/a.md'
]) {
  test(`白名单以外的写法报「无法识别」：${url}`, async t => {
    assert.deepEqual(
      found(await pinFixture(t, url)).map(item => item.kind),
      ['unsupported']
    );
  });
}

test('只有模板文件允许 ref 写成占位符', async t => {
  const placeholders = [
    'https://github.com/aiao-io/rxdb/blob/<SHA>/requirements/stories/US-XXX-*.md',
    'https://github.com/aiao-io/rxdb/blob/XXX/README.md',
    'https://raw.githubusercontent.com/aiao-io/rxdb/<commit>/README.md'
  ].join('\n');
  assert.deepEqual((await pinFixture(t, placeholders, 'requirements/stories/story.template.md')).errors, []);
  assert.deepEqual(
    found(await pinFixture(t, placeholders)).map(item => item.kind),
    ['unpinned', 'unpinned', 'unpinned']
  );
  assert.deepEqual(
    found(await pinFixture(t, `${pMain('a.md')}`, 'requirements/stories/story.template.md')).map(item => item.kind),
    ['unpinned']
  );
});

// 钉了 40 位 SHA 还不够：SHA 必须连同仓库登记在 requirements/external/pinned-commits.json，
// 随手贴的任意提交（甚至不存在的提交）不能因为「长得像 SHA」就通过。CI 里没有平台仓库的检出，路径不核实。
test('指向 aiao-io/rxdb 的链接钉的 SHA 必须已登记', async t => {
  const f = await fixture(t);
  const registered = '3e75ddd35af44a056dc4794555642fde17c15e35';
  const other = 'bc30421ef23bed54ea596377141a8b91e7f42eb6';
  await f.put(
    pinnedCommitRegistryPath,
    JSON.stringify([{ repository: 'aiao-io/rxdb', commit: registered, source: 'v0.0.29' }])
  );
  await f.put(
    'requirements/pinned.md',
    [
      `[登记过](https://github.com/aiao-io/rxdb/blob/${registered}/README.md)`,
      `[没登记](https://github.com/aiao-io/rxdb/tree/${other}/docker/sql)`,
      `[原文没登记](https://raw.githubusercontent.com/aiao-io/rxdb/${other}/README.md)`
    ].join('\n') + '\n'
  );
  const report = await f.run();
  const unregistered = report.errors.filter(error => error.includes('unregistered commit'));
  assert.equal(unregistered.length, 2, JSON.stringify(report));
  has(report, `tree/${other}/docker/sql`);
  await f.put(
    pinnedCommitRegistryPath,
    JSON.stringify([
      { repository: 'aiao-io/rxdb', commit: registered, source: 'v0.0.29' },
      { repository: 'aiao-io/rxdb', commit: other, source: 'rxdb main read for the templates' }
    ])
  );
  assert.deepEqual((await f.run()).errors, []);
});

test('指向 aiao-io/aiao 的链接同样要钉已登记的提交，登记的仓库必须与链接的仓库相同', async t => {
  const f = await fixture(t);
  const release = '555ccb5a68171c8db7c1cc2ae2eb78eb41c8a996';
  const legacy = '3e75ddd35af44a056dc4794555642fde17c15e35';
  await f.put(
    pinnedCommitRegistryPath,
    JSON.stringify([
      { repository: 'aiao-io/aiao', commit: release, source: 'v0.0.30' },
      { repository: 'aiao-io/rxdb', commit: legacy, source: 'v0.0.29' }
    ])
  );
  await f.put(
    'requirements/pinned.md',
    [
      `[登记过](https://github.com/aiao-io/aiao/blob/${release}/README.md)`,
      `[旧仓库登记过](https://github.com/aiao-io/rxdb/blob/${legacy}/README.md)`,
      '[仓库](https://github.com/aiao-io/aiao)',
      '[其他产品仓库不算](https://github.com/aiao-io/aiao-media/blob/main/README.md)'
    ].join('\n') + '\n'
  );
  assert.deepEqual((await f.run()).errors, []);
  await f.put(
    'requirements/pinned.md',
    [
      '[分支](https://github.com/aiao-io/aiao/blob/main/README.md)',
      `[登记在另一个仓库](https://github.com/aiao-io/aiao/blob/${legacy}/README.md)`
    ].join('\n') + '\n'
  );
  const report = await f.run();
  has(report, 'Link into aiao-io/aiao must pin a full commit SHA');
  has(report, `Link into aiao-io/aiao pins an unregistered commit ${legacy}`);
  await f.put(
    pinnedCommitRegistryPath,
    JSON.stringify([{ repository: 'aiao-io/other', commit: release, source: 'x' }])
  );
  has(await f.run(), `Invalid pinned commit entry aiao-io/other@${release}`);
});

test('有钉 SHA 的 rxdb 链接时，登记表缺失或格式不对直接报错', async t => {
  const f = await fixture(t);
  const sha = '3e75ddd35af44a056dc4794555642fde17c15e35';
  await f.put('requirements/pinned.md', `[固定](https://github.com/aiao-io/rxdb/blob/${sha}/README.md)\n`);
  has(await f.run(), 'Missing pinned commit registry');
  await f.put(pinnedCommitRegistryPath, '{not json');
  has(await f.run(), 'Missing pinned commit registry');
  await f.put(pinnedCommitRegistryPath, JSON.stringify({ repository: 'aiao-io/rxdb', commit: sha }));
  has(await f.run(), 'Missing pinned commit registry');
  await f.put(
    pinnedCommitRegistryPath,
    JSON.stringify([
      { repository: 'aiao-io/rxdb', commit: sha, source: 'v0.0.29' },
      { repository: 'aiao-io/rxdb', commit: sha, source: 'again' },
      { repository: 'aiao-io/rxdb', commit: '3e75ddd', source: 'short' },
      { repository: 'aiao-io/rxdb', commit: 'bc30421ef23bed54ea596377141a8b91e7f42eb6' }
    ])
  );
  const report = await f.run();
  has(report, `Duplicate pinned commit aiao-io/rxdb@${sha}`);
  has(report, 'Invalid pinned commit entry aiao-io/rxdb@3e75ddd');
  has(report, 'Invalid pinned commit entry aiao-io/rxdb@bc30421ef23bed54ea596377141a8b91e7f42eb6');
});

test('checks summary prose against YAML rather than accepting stale copies', async t => {
  const f = await fixture(t);
  await f.put('requirements/README.md', '当前 2 条故事：1 条 Done，1 条 In Progress。\n');
  await f.put('requirements/verification-report.md', '> 当前 **1 Done / 1 In Progress / 0 Backlog，共 2 条**。\n');
  assert.deepEqual((await f.run()).errors, []);
  await f.change('requirements/README.md', '当前 2 条故事', '当前 3 条故事');
  await f.change('requirements/verification-report.md', '1 Done', '2 Done');
  const report = await f.run();
  has(report, 'Summary total disagrees');
  has(report, 'Summary count for Done disagrees');
});

async function namespacedFixture(t) {
  const f = await fixture(t);
  const { readdir, rename } = await import('node:fs/promises');
  async function migrate(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await migrate(path);
        continue;
      }
      if (!entry.name.endsWith('.md')) continue;
      const text = (await readFile(path, 'utf8'))
        .replaceAll('epic-001-test', 'MEDIA-EPIC-001')
        .replaceAll('US-', 'MEDIA-US-');
      await writeFile(path, text);
      const name = entry.name.replace('epic-001-test', 'MEDIA-EPIC-001').replace(/^US-/, 'MEDIA-US-');
      if (name !== entry.name) await rename(path, join(directory, name));
    }
  }
  await migrate(join(f.root, 'requirements'));
  await f.put(
    platformIndexPath,
    JSON.stringify([platformEntry('US-203', 'adapter/US-203-supabase-adapter.md')], null, 2)
  );
  return {
    ...f,
    run: () => auditRequirements(f.root, { namespace: 'MEDIA' })
  };
}

const platformIndexPath = 'requirements/external/rx-platform-stories.json';
const platformCommit = '555ccb5a68171c8db7c1cc2ae2eb78eb41c8a996';
function platformEntry(id, file) {
  const path = `requirements/stories/${file}`;
  return { id, title: '平台故事', path, url: `https://github.com/aiao-io/aiao/blob/${platformCommit}/${path}` };
}
const withCapability = (f, ref) =>
  f.change(
    'requirements/stories/test/MEDIA-US-002-test.md',
    'tags: [test]',
    `tags: [test]\ncapabilities:\n  - ref: ${ref}\n    integration: pending`
  );

test('isolates namespaced application progress while resolving capabilities from the mirrored platform index', async t => {
  const f = await namespacedFixture(t);
  await withCapability(f, 'rx:US-203');
  const report = await f.run();
  assert.deepEqual(report.errors, []);
  assert.equal(report.total, 2);
  assert.equal(report.storyCounts.Done, 1);
});

test('rejects capabilities missing from the mirrored platform index without accepting platform completion as evidence', async t => {
  const f = await namespacedFixture(t);
  await withCapability(f, 'rx:US-999');
  has(await f.run(), 'Missing capability rx:US-999');
});

test('rejects a mirrored platform index entry whose id, path and pinned URL disagree', async t => {
  const f = await namespacedFixture(t);
  await withCapability(f, 'rx:US-203');
  const mismatched = [
    { ...platformEntry('US-203', 'adapter/US-204-sqlite-wasm-adapter.md') },
    {
      ...platformEntry('US-205', 'adapter/US-205-sqliteai-adapter.md'),
      url: 'https://github.com/aiao-io/aiao/blob/main/requirements/stories/adapter/US-205-sqliteai-adapter.md'
    },
    { ...platformEntry('US-206', 'adapter/US-206-x.md'), title: '' }
  ];
  await f.put(platformIndexPath, JSON.stringify(mismatched));
  const report = await f.run();
  has(report, 'Invalid platform story index entry US-203');
  has(report, 'Invalid platform story index entry US-205');
  has(report, 'Invalid platform story index entry US-206');
  has(report, 'Missing capability rx:US-203');
});

test('reports a missing mirrored platform index instead of crashing', async t => {
  const f = await namespacedFixture(t);
  await withCapability(f, 'rx:US-203');
  await rm(join(f.root, platformIndexPath));
  has(await f.run(), 'Missing platform story index');
});

test('rejects legacy story identifiers in a namespaced application', async t => {
  const f = await fixture(t);
  const report = await auditRequirements(f.root, { namespace: 'MEDIA' });
  has(report, 'Invalid story/epic id');
});

test('标题锚点只保留文本片段，嵌套标签和残留尖括号不会重新组成标签', async t => {
  const f = await fixture(t);
  await f.put(
    'requirements/CONVENTIONS.md',
    '# 写作约定\n## <b>有效标题</b>\n## <scr<script>ipt>标题\n## left<right\n'
  );
  await f.put(
    'README.md',
    '[正常标签](requirements/CONVENTIONS.md#有效标题)\n[嵌套标签](requirements/CONVENTIONS.md#ipt标题)\n[残留符号](requirements/CONVENTIONS.md#leftright)\n'
  );
  assert.deepEqual((await f.run()).errors, []);
});

/** 四份模板的最小合规内容：需求门禁以 `templates: true` 校验它们，模板本身不进故事统计。 */
const storyTemplate = id => `---
id: ${id}-US-XXX
title: 简短标题
status: Backlog
priority: Medium
epic: ${id}-EPIC-XXX
created: YYYY-MM-DD
updated: YYYY-MM-DD
dependsOn: []
tags: []
---
# 用户故事：简短标题
## 作为/我想要/以便
**作为** [角色]
## 范围边界
### In Scope
- [能力]
### Out of Scope
- [不做]
## 验收标准
| #   | 前置条件 | 操作   | 预期结果 | 状态 |
| --- | -------- | ------ | -------- | ---- |
| 1   | [条件]   | [动作] | [结果]   | ⬜   |
## 技术笔记
[笔记]
## 实现文件
- 相对路径 — [作用]
## References
- [需求约定](../../CONVENTIONS.md)
`;
const epicTemplate = id => `---
id: ${id}-EPIC-XXX
status: Backlog
---
# 史诗标题
## 目标
- [ ] [目标]（[${id}-US-XXX](../stories/<domain>/${id}-US-XXX-*.md)）
## 故事
- [${id}-US-XXX 标题](../stories/<domain>/${id}-US-XXX-*.md) (Priority)
`;
const reviewTemplate = `---
id: RV-<uuid>
title: '<问题一句话>'
project: '<真实 Nx 项目名>'
status: Open
severity: '<P0 | P1 | P2 | P3>'
---
# <ID>：<问题一句话>
复核按 [约定](../../CONVENTIONS.md) 改状态。
`;
const codeScanningTemplate = `---
id: CS-XXX
number: 0
status: Open
---
# CS-XXX [规则名]
`;
async function templatedFixture(t) {
  const f = await namespacedFixture(t);
  await f.put('requirements/stories/story.template.md', storyTemplate('MEDIA'));
  await f.put('requirements/epics/epic.template.md', epicTemplate('MEDIA'));
  await f.put('requirements/reviews/review.template.md', reviewTemplate);
  await f.put('requirements/code-scanning/code-scanning.template.md', codeScanningTemplate);
  return { ...f, run: () => auditRequirements(f.root, { namespace: 'MEDIA', templates: true }) };
}

test('模板齐全且与门禁规则一致时通过，模板本身不计入故事与史诗', async t => {
  const f = await templatedFixture(t);
  const report = await f.run();
  assert.deepEqual(report.errors, []);
  assert.equal(report.total, 2);
});

test('缺少任一模板时报错', async t => {
  const f = await templatedFixture(t);
  await rm(join(f.root, 'requirements/reviews/review.template.md'));
  has(await f.run(), 'Missing template requirements/reviews/review.template.md');
});

test('故事模板必须用本产品的编号前缀，并带齐门禁要求的字段与章节', async t => {
  const f = await templatedFixture(t);
  await f.put(
    'requirements/stories/story.template.md',
    storyTemplate('MEDIA')
      .replace('id: MEDIA-US-XXX', 'id: <APP>-US-XXX')
      .replace('dependsOn: []\n', '')
      .replace('## 技术笔记\n[笔记]\n', '')
      .replace('### Out of Scope\n- [不做]\n', '')
  );
  const report = await f.run();
  has(report, 'story.template.md: Template id must be MEDIA-US-XXX');
  has(report, 'story.template.md: Template frontmatter lacks dependsOn');
  has(report, 'story.template.md: Template lacks section 技术笔记');
  has(report, 'story.template.md: Template lacks In Scope / Out of Scope');
});

test('史诗、review 与 code-scanning 模板的编号占位与章节必须对得上', async t => {
  const f = await templatedFixture(t);
  await f.put('requirements/epics/epic.template.md', epicTemplate('ADMIN').replace('## 故事\n', ''));
  await f.put('requirements/reviews/review.template.md', reviewTemplate.replace('RV-<uuid>', 'RV-XXX'));
  await f.put('requirements/code-scanning/code-scanning.template.md', codeScanningTemplate.replace('CS-XXX', 'CS-001'));
  const report = await f.run();
  has(report, 'epic.template.md: Template id must be MEDIA-EPIC-XXX');
  has(report, 'epic.template.md: Template lacks section 故事');
  has(report, 'review.template.md: Template id must be RV-<uuid>');
  has(report, 'code-scanning.template.md: Template id must be CS-XXX');
});

// 故事模板复制到 stories/<domain>/、review 模板复制到 reviews/<projectKey>/ 后使用，比模板自己深一层。
// 门禁按复制后的位置解析这两份模板里的相对链接：照抄 `../CONVENTIONS.md` 这种只在模板目录里成立的写法会被拦下。
test('故事与 review 模板的相对链接按复制后的位置解析', async t => {
  const f = await templatedFixture(t);
  await f.put(
    'requirements/stories/story.template.md',
    storyTemplate('MEDIA').replace('(../../CONVENTIONS.md)', '(../CONVENTIONS.md)')
  );
  await f.put(
    'requirements/reviews/review.template.md',
    reviewTemplate.replace('../../CONVENTIONS.md', '../CONVENTIONS.md')
  );
  const report = await f.run();
  has(report, 'story.template.md: Broken local link ../CONVENTIONS.md');
  has(report, 'review.template.md: Broken local link ../CONVENTIONS.md');
});

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('仓库现状：真实模板复制到规定位置后，链接与锚点仍然有效', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'aiao-requirements-template-copy-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repo');
  await cp(join(repositoryRoot, 'requirements'), join(root, 'requirements'), { recursive: true });
  await cp(join(repositoryRoot, 'README.md'), join(root, 'README.md'));
  const read = path => readFile(join(repositoryRoot, path), 'utf8');
  const storyCopy = 'requirements/stories/platform/MEDIA-US-099-template-copy.md';
  const reviewCopy = 'requirements/reviews/aiao-media-api/RV-0190aaaabbbbccccddddeeeeffff0000-template-copy.md';
  await writeFile(
    join(root, storyCopy),
    (await read('requirements/stories/story.template.md'))
      .replaceAll('MEDIA-US-XXX', 'MEDIA-US-099')
      .replace('MEDIA-EPIC-XXX', 'MEDIA-EPIC-001')
      .replaceAll('YYYY-MM-DD', '2026-12-15')
  );
  await writeFile(
    join(root, reviewCopy),
    (await read('requirements/reviews/review.template.md')).replaceAll(
      'RV-<uuid>',
      'RV-0190aaaabbbbccccddddeeeeffff0000'
    )
  );
  const report = await auditRequirements(root, { namespace: 'MEDIA', templates: true });
  const linkErrors = report.errors.filter(
    error => (error.startsWith(storyCopy) || error.startsWith(reviewCopy)) && /link|anchor|rxdb/i.test(error)
  );
  assert.deepEqual(linkErrors, []);
  assert.deepEqual(
    report.errors.filter(error => error.startsWith(reviewCopy)),
    [],
    'review 记录照模板新建后门禁应当直接通过'
  );
  assert.ok(report.linksChecked > 0);
});
