import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { open, readFile, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { visit as visitMarkdown } from 'unist-util-visit';
import { LineCounter, parseDocument, visit as visitYaml } from 'yaml';

const statuses = ['Done', 'In Progress', 'In Review', 'Backlog', 'Blocked'];
const symbols = {
  Done: '✅',
  'In Progress': '🚧',
  'In Review': '👀',
  Backlog: '⬜',
  Blocked: '🚫'
};
const sections = ['作为/我想要/以便', '范围边界', '验收标准', '技术笔记', '实现文件', 'References'];
const within = (root, path) => {
  const part = relative(root, path);
  return part === '' || (part !== '..' && !part.replaceAll('\\', '/').startsWith('../') && !isAbsolute(part));
};
function withoutFences(text) {
  let fence;
  return text
    .split('\n')
    .map(line => {
      const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (match) {
        if (!fence) fence = match[1];
        else if (match[1][0] === fence[0] && match[1].length >= fence.length && /^\s*(?:`+|~+)\s*$/.test(line))
          fence = undefined;
        return '';
      }
      return fence ? '' : line;
    })
    .join('\n');
}
function section(text, name) {
  const start = new RegExp(`^## ${name}\\s*$`, 'm').exec(text);
  if (!start) return null;
  const tail = text.slice(start.index + start[0].length);
  const next = /^## /m.exec(tail);
  return next ? tail.slice(0, next.index) : tail;
}
function links(text) {
  const results = [];
  // All inline links/images and reference definitions in the agreed Markdown
  // format are checked; literal examples in fenced code are not links.
  const pattern =
    /\[[^\]\n]*\]\((<[^>\n]+>|[^\s)]+)(?:\s+["'][^\n]*?["'])?\)|^\s{0,3}\[[^\]\n]+\]:\s*(<[^>\n]+>|[^\s]+)/gm;
  for (const match of withoutFences(text).matchAll(pattern)) results.push((match[1] ?? match[2]).replace(/^<|>$/g, ''));
  return results;
}
function anchors(text) {
  const result = new Set();
  const counts = new Map();
  const body = withoutFences(text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, ''));
  for (const match of body.matchAll(/^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/gm)) {
    const label = match[1].split(/<[^>]*>|[<>]/g).join('');
    const base = label
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '')
      .replace(/\s/g, '-');
    let slug = base;
    let count = counts.get(base) ?? 0;
    while (result.has(slug)) slug = `${base}-${++count}`;
    counts.set(base, count);
    result.add(slug);
  }
  for (const match of body.matchAll(/\b(?:id|name)=["']([^"']+)["']/g)) result.add(match[1]);
  return result;
}
async function markdownFiles(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...(await markdownFiles(path)));
    else if (entry.isFile() && entry.name.endsWith('.md')) result.push(path);
  }
  return result.sort();
}
function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

/**
 * 平台故事（rxdb:US-XXX）留在 aiao-io/rxdb。本仓库只镜像一份按固定提交生成的索引，
 * 能力引用对照它校验：id、路径与固定提交 URL 三者一致的条目才算存在。
 */
/**
 * 收集文档里的 rxdb 候选 URL，做到「GitHub 渲染成什么链接，门禁就查什么链接」：
 *   - 正文用 GFM 解析器（mdast-util-from-markdown + micromark-extension-gfm）解析，取 link / image / definition 的 url
 *     （行内链接、引用式定义、`<…>` 与 GFM 裸 URL 自动链接都是 link 节点）。GitHub 的自动链接遇到空白或 `<` 才结束，
 *     紧跟的中文与全角标点会被吞进 href——那就是 GitHub 实际渲染出的坏链接，照样判定；
 *   - code、inlineCode、html 节点不渲染成链接（html 里的 href / src 除外），按「代码文本」规则补扫；
 *   - frontmatter 解析成 YAML 后，对每个字符串值按同样规则补扫。
 * 一个候选里如果又出现 `http(s)://`（自动链接吞进了第二个 URL），拆开各自判定。
 *
 * @returns {{ candidates: { url: string, line: number }[], frontmatterInvalid: boolean }}
 */
function rxdbCandidates(text) {
  const candidates = [];
  const add = (url, line) => {
    for (const part of url.split(/(?=https?:\/\/)/i)) if (part) candidates.push({ url: part, line });
  };
  /** 代码文本：从 `http(s)://` 或 `//` 起，遇到空白、引号、`<`、`>`、反引号或非 ASCII 字符截止，再去掉末尾 ASCII 标点。 */
  const scanText = (value, firstLine) => {
    for (const match of value.matchAll(/(?:https?:)?\/\/[^\s"'<>`\u0080-￿]+/gi))
      add(
        match[0].replace(/[.,;:!?*_)\]}]+$/, ''),
        firstLine + (value.slice(0, match.index).match(/\n/g)?.length ?? 0)
      );
  };
  let body = text;
  let frontmatterInvalid = false;
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (frontmatter) {
    // 正文保留同样的行数，节点的行号与原文一致。
    body = '\n'.repeat(frontmatter[0].match(/\n/g).length) + text.slice(frontmatter[0].length);
    const lineCounter = new LineCounter();
    const document = parseDocument(frontmatter[1], { lineCounter });
    if (document.errors.length > 0) frontmatterInvalid = true;
    else
      visitYaml(document, {
        Scalar(_, node) {
          if (typeof node.value === 'string') scanText(node.value, lineCounter.linePos(node.range[0]).line + 1);
        }
      });
  }
  const tree = fromMarkdown(body, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  visitMarkdown(tree, node => {
    const line = node.position?.start.line ?? 1;
    if (node.type === 'link' || node.type === 'image' || node.type === 'definition') add(node.url, line);
    else if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'html')
      scanText(body.slice(node.position.start.offset, node.position.end.offset), line);
  });
  return { candidates, frontmatterInvalid };
}

/**
 * 用 `new URL()` 判定一个候选是不是指向 aiao-io/rxdb：协议相对的 `//…` 按 https 补全；主机只认 github.com 与
 * raw.githubusercontent.com（不区分大小写，`www.` 视为同一主机）；路径前两段必须是 aiao-io/rxdb（不区分大小写）。
 *
 * @returns {{ raw: boolean, segments: string[] } | null} 不是 rxdb 链接时为 null；segments 是仓库名之后的路径段（已解码）
 */
function rxdbTarget(candidate) {
  let url;
  try {
    url = new URL(candidate.startsWith('//') ? `https:${candidate}` : candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'github.com' && host !== 'raw.githubusercontent.com') return null;
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .map(segment => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  if (segments[0]?.toLowerCase() !== 'aiao-io' || segments[1]?.toLowerCase() !== 'rxdb') return null;
  return { raw: host === 'raw.githubusercontent.com', segments: segments.slice(2) };
}

const digits = /^\d+$/;
const fullSha = /^[0-9a-f]{40}$/;
/**
 * 不指向文件内容、因而不需要钉提交的 rxdb 页面。段数写死，子页按白名单：`pull/<N>` 后面只允许 `files`、`checks`、
 * `commits` 与 `commits/<40 位 SHA>`，`actions/runs/<N>` 后面只允许 `job/<N>` 与 `attempts/<N>`；其余路径一律「无法识别」。
 * 判定用 new URL().pathname 归一化后的路径，`..`、`%2e%2e` 不能把文件引用伪装成这些页面。
 */
const rxdbPage = [
  segments => segments.length === 0,
  segments =>
    segments[0] === 'pull' &&
    digits.test(segments[1] ?? '') &&
    (segments.length === 2 ||
      (segments.length === 3 && ['files', 'checks', 'commits'].includes(segments[2])) ||
      (segments.length === 4 && segments[2] === 'commits' && fullSha.test(segments[3]))),
  segments => segments[0] === 'issues' && segments.length === 2 && digits.test(segments[1]),
  segments => segments[0] === 'commit' && segments.length === 2 && fullSha.test(segments[1]),
  segments =>
    segments[0] === 'actions' &&
    segments[1] === 'runs' &&
    digits.test(segments[2] ?? '') &&
    (segments.length === 3 ||
      (segments.length === 5 && ['job', 'attempts'].includes(segments[3]) && digits.test(segments[4])))
];

/**
 * 把一个 rxdb 链接分成三类：文件引用（blob / tree / raw / blame 与 raw.githubusercontent.com，
 * `tree/<ref>` 不带路径也算），返回它钉的 ref；放行的页面；以及两者都不是的写法。
 *
 * @returns {{ kind: 'file', ref: string } | { kind: 'page' } | { kind: 'unsupported' }}
 */
function classifyRxdbTarget({ raw, segments }) {
  if (raw) return segments.length > 0 ? { kind: 'file', ref: segments[0] } : { kind: 'unsupported' };
  if (['blob', 'tree', 'raw', 'blame'].includes(segments[0]?.toLowerCase()) && segments.length >= 2)
    return { kind: 'file', ref: segments[1] };
  return rxdbPage.some(matches => matches(segments)) ? { kind: 'page' } : { kind: 'unsupported' };
}

export const platformStoryIndexPath = 'requirements/external/rxdb-platform-stories.json';
/**
 * 登记过的 aiao-io/rxdb 固定提交。需求文档里指向 rxdb 的链接必须钉其中之一：
 * 钉 40 位 SHA 只证明链接不会漂移，登记才证明这个提交是有意引用的（发版 tag、读取模板的那次 main 等）。
 * CI 里没有 rxdb 检出，链接的路径不核实。
 */
export const pinnedCommitRegistryPath = 'requirements/external/rxdb-pinned-commits.json';

/**
 * 读登记表：`[{ commit: <40 位小写十六进制>, source: <为什么引用它> }]`。
 *
 * @returns {Promise<Set<string> | null>} 读不到或不是数组时报错并返回 null
 */
async function readPinnedCommits(root, error) {
  const path = join(root, pinnedCommitRegistryPath);
  let entries;
  try {
    entries = JSON.parse(await readFile(path, 'utf8'));
  } catch (failure) {
    if (failure.code !== 'ENOENT' && !(failure instanceof SyntaxError)) throw failure;
    error(path, 'Missing rxdb pinned commit registry (unreadable or invalid JSON).');
    return null;
  }
  if (!Array.isArray(entries)) {
    error(path, 'Missing rxdb pinned commit registry (expected an array).');
    return null;
  }
  const result = new Set();
  for (const entry of entries) {
    const commit = entry?.commit;
    const valid = /^[0-9a-f]{40}$/.test(commit ?? '') && typeof entry.source === 'string' && entry.source.trim() !== '';
    if (!valid) error(path, `Invalid rxdb pinned commit entry ${commit}.`);
    else if (result.has(commit)) error(path, `Duplicate rxdb pinned commit ${commit}.`);
    else result.add(commit);
  }
  return result;
}
const platformStoryUrl = /^https:\/\/github\.com\/aiao-io\/rxdb\/blob\/[0-9a-f]{40}\/(requirements\/stories\/.+\.md)$/;
async function readPlatformStoryIndex(root, error) {
  const path = join(root, platformStoryIndexPath);
  let entries;
  try {
    entries = JSON.parse(await readFile(path, 'utf8'));
  } catch (failure) {
    if (failure.code !== 'ENOENT' && !(failure instanceof SyntaxError)) throw failure;
    error(path, 'Missing rxdb platform story index (unreadable or invalid JSON).');
    return null;
  }
  if (!Array.isArray(entries)) {
    error(path, 'Missing rxdb platform story index (expected an array).');
    return null;
  }
  const result = new Set();
  for (const entry of entries) {
    const id = entry?.id;
    const url = platformStoryUrl.exec(entry?.url ?? '');
    const valid =
      /^US-\d{3}$/.test(id ?? '') &&
      typeof entry.title === 'string' &&
      entry.title.trim() !== '' &&
      typeof entry.path === 'string' &&
      entry.path.split('/').at(-1).startsWith(`${id}-`) &&
      url?.[1] === entry.path;
    if (!valid) error(path, `Invalid rxdb platform story index entry ${id}.`);
    else if (result.has(id)) error(path, `Duplicate rxdb platform story index entry ${id}.`);
    else result.add(id);
  }
  return result;
}

/** 新建文档要复制的四份模板（相对仓库根）。它们不是故事或史诗，不进统计，但必须与门禁规则对得上。 */
export const templateFiles = {
  story: 'requirements/stories/story.template.md',
  epic: 'requirements/epics/epic.template.md',
  review: 'requirements/reviews/review.template.md',
  codeScanning: 'requirements/code-scanning/code-scanning.template.md'
};
/**
 * 复制后比模板自己深一层的模板：故事放进 `stories/<domain>/`，review 放进 `reviews/<projectKey>/`。
 * 门禁按复制后的位置解析它们的相对链接，只在模板目录里成立的 `../CONVENTIONS.md` 会被拦下。
 */
const templateCopyDirectory = new Map([
  [templateFiles.story, '<domain>'],
  [templateFiles.review, '<projectKey>']
]);
const storyTemplateKeys = ['id', 'title', 'status', 'priority', 'epic', 'created', 'updated', 'dependsOn', 'tags'];

/**
 * 校验模板：存在、编号占位用本产品前缀（review 用 `RV-<uuid>`、code-scanning 用 `CS-XXX`），
 * 故事模板带齐门禁检查的 frontmatter 字段与章节，史诗模板带门禁读取的「目标」「故事」两节。
 * 照模板新建的文档因此能直接通过门禁。
 */
async function auditTemplates(root, documents, { storyPrefix, epicPrefix }, error) {
  const expectedIds = {
    story: `${storyPrefix}-XXX`,
    epic: `${epicPrefix}-XXX`,
    review: 'RV-<uuid>',
    codeScanning: 'CS-XXX'
  };
  for (const [kind, file] of Object.entries(templateFiles)) {
    const path = join(root, file);
    const text = documents.get(path);
    if (text === undefined) {
      error(path, `Missing template ${file}.`);
      continue;
    }
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? '';
    const field = name => new RegExp(`^${name}:[ \\t]*(.*?)[ \\t]*(?:#.*)?$`, 'm').exec(frontmatter)?.[1];
    if (field('id') !== expectedIds[kind]) error(path, `Template id must be ${expectedIds[kind]}.`);
    if (kind === 'story') {
      for (const key of storyTemplateKeys)
        if (field(key) === undefined) error(path, `Template frontmatter lacks ${key}.`);
      for (const name of sections) if (section(text, name) === null) error(path, `Template lacks section ${name}.`);
      if (!/^### In Scope\s*$/m.test(text) || !/^### Out of Scope\s*$/m.test(text))
        error(path, 'Template lacks In Scope / Out of Scope.');
    }
    if (kind === 'epic')
      for (const name of ['目标', '故事'])
        if (section(text, name) === null) error(path, `Template lacks section ${name}.`);
  }
}

/** Read-only audit. It cannot establish real provider, deployment or release evidence. */
export async function auditRequirements(root, { namespace = '', repositoryRoot = root, templates = false } = {}) {
  root = resolve(root);
  repositoryRoot = resolve(repositoryRoot);
  const storyPrefix = namespace ? `${namespace}-US` : 'US';
  const epicPrefix = namespace ? `${namespace}-EPIC` : 'epic';
  const report = {
    storyCounts: Object.fromEntries(statuses.map(status => [status, 0])),
    total: 0,
    linksChecked: 0,
    anchorsChecked: 0,
    errors: []
  };
  const documents = new Map();
  const stories = new Map();
  const epics = new Map();
  const error = (path, message) => report.errors.push(`${relative(root, path)}: ${message}`);
  for (const path of await markdownFiles(join(root, 'requirements'))) documents.set(path, await readFile(path, 'utf8'));
  const readme = join(root, 'README.md');
  try {
    documents.set(readme, await readFile(readme, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const [path, text] of documents) {
    const local = relative(root, path).replaceAll('\\', '/');
    const story = /^requirements\/stories\/[^/]+\/(?:[A-Z]+-)?US-\d+[^/]*\.md$/.test(local);
    const epic = /^requirements\/epics\/(?:epic|[A-Z]+-EPIC)-\d+[^/]*\.md$/.test(local);
    if (!story && !epic) continue;
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!match) {
      error(path, 'Missing YAML frontmatter.');
      continue;
    }
    let metadata;
    try {
      const parsed = parseDocument(match[1], { uniqueKeys: true });
      if (parsed.errors.length || parsed.warnings.length) throw new Error('Invalid YAML.');
      metadata = parsed.toJS({ maxAliasCount: 0 });
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('Invalid frontmatter.');
    } catch {
      error(path, 'Invalid YAML frontmatter (duplicate keys and aliases are not allowed).');
      continue;
    }
    if (!statuses.includes(metadata.status)) error(path, 'Unknown status.');
    const expected =
      story ?
        new RegExp(`^${storyPrefix}-\\d{3}$`)
      : new RegExp(`^${epicPrefix}-\\d{3}${namespace ? '' : '-[a-z0-9-]+'}$`);
    if (!expected.test(metadata.id)) error(path, 'Invalid story/epic id.');
    else if (story ? !local.split('/').at(-1).startsWith(`${metadata.id}-`) : !local.endsWith(`/${metadata.id}.md`))
      error(path, 'Frontmatter id disagrees with the filename.');
    const collection = story ? stories : epics;
    if (collection.has(metadata.id)) error(path, `Duplicate id ${metadata.id}.`);
    collection.set(metadata.id, { ...metadata, path, text });
    if (!story) continue;
    if (typeof metadata.title !== 'string' || !metadata.title.trim()) error(path, 'Missing title.');
    if (!['High', 'Medium', 'Low'].includes(metadata.priority)) error(path, 'Invalid priority.');
    if (!Array.isArray(metadata.tags) || metadata.tags.some(tag => typeof tag !== 'string' || !tag))
      error(path, 'Invalid tags.');
    if (
      !Array.isArray(metadata.dependsOn) ||
      metadata.dependsOn.some(id => typeof id !== 'string') ||
      new Set(metadata.dependsOn).size !== metadata.dependsOn.length
    ) {
      error(path, 'dependsOn must be a unique array of story ids.');
      stories.get(metadata.id).dependsOn = [];
    }
    if (!validDate(metadata.created) || !validDate(metadata.updated) || metadata.created > metadata.updated)
      error(path, 'Invalid or reversed created/updated date.');
    for (const name of sections) if (section(text, name) === null) error(path, `Missing section ${name}.`);
    if (!/^### In Scope\s*$/m.test(text) || !/^### Out of Scope\s*$/m.test(text))
      error(path, 'Missing In Scope / Out of Scope boundary.');
    const ac = [...(section(text, '验收标准') ?? '').matchAll(/^\|\s*(\d+)\s*\|([^\n]*)$/gm)];
    if (!ac.length) error(path, 'No acceptance criteria.');
    for (const [index, row] of ac.entries()) {
      const cells = row[2].split('|').map(cell => cell.trim());
      const state = cells.at(-2);
      if (Number(row[1]) !== index + 1 || cells.length !== 5 || !['✅', '⚠️', '⬜'].includes(state))
        error(path, 'Invalid acceptance criterion row, number or state.');
      if (metadata.status === 'Done' && state !== '✅') error(path, 'Done story has an unpassed acceptance criterion.');
      if (metadata.status === 'Backlog' && state === '✅')
        error(path, 'Backlog story has a passed acceptance criterion.');
    }
    if (statuses.includes(metadata.status)) report.storyCounts[metadata.status]++;
  }
  report.total = stories.size;
  for (const story of stories.values()) {
    if (!epics.has(story.epic)) error(story.path, `Missing epic ${story.epic}.`);
    for (const id of story.dependsOn ?? []) {
      const dependency = stories.get(id);
      if (!dependency) error(story.path, `Missing hard dependency ${id}.`);
      else if (story.status === 'Done' && dependency.status !== 'Done')
        error(story.path, `Done story depends on unfinished ${id}.`);
    }
  }
  if (templates)
    await auditTemplates(root, documents, { storyPrefix, epicPrefix: namespace ? `${namespace}-EPIC` : 'epic' }, error);
  const declaresCapabilities = [...stories.values()].some(story => story.capabilities?.length);
  const platformStories = declaresCapabilities ? await readPlatformStoryIndex(root, error) : null;
  for (const story of stories.values()) {
    for (const capability of story.capabilities ?? []) {
      if (!/^rxdb:US-\d{3}$/.test(capability.ref ?? '')) {
        error(story.path, 'Invalid capability reference.');
        continue;
      }
      if (!platformStories?.has(capability.ref.slice('rxdb:'.length)))
        error(story.path, `Missing capability ${capability.ref}.`);
      if (!['pending', 'verified'].includes(capability.integration))
        error(story.path, `Invalid capability integration for ${capability.ref}.`);
    }
  }
  const visited = new Set();
  function visit(id, stack) {
    if (stack.includes(id)) {
      error(stories.get(id).path, `Dependency cycle: ${[...stack, id].join(' -> ')}.`);
      return;
    }
    if (visited.has(id)) return;
    const story = stories.get(id);
    if (!story) return;
    for (const dependency of story.dependsOn ?? []) visit(dependency, [...stack, id]);
    visited.add(id);
  }
  for (const id of stories.keys()) visit(id, []);
  for (const epic of epics.values()) {
    const members = [...stories.values()].filter(story => story.epic === epic.id);
    if (!members.length) {
      error(epic.path, 'Epic has no stories.');
      continue;
    }
    const expected =
      members.every(story => story.status === 'Done') ? 'Done'
      : members.every(story => story.status === 'Backlog') ? 'Backlog'
      : 'In Progress';
    if (epic.status !== expected) error(epic.path, `Derived epic status must be ${expected}.`);
    const listed = section(epic.text, '故事') ?? '';
    for (const story of members)
      if (!links(listed).some(link => resolve(dirname(epic.path), link) === story.path))
        error(epic.path, `Missing story index entry ${story.id}.`);
    for (const row of (section(epic.text, '目标') ?? '').split('\n')) {
      const checkbox = /^- \[([ xX])\]/.exec(row);
      if (!checkbox) continue;
      const targets = links(row).map(link =>
        [...stories.values()].find(story => resolve(dirname(epic.path), link) === story.path)
      );
      if (!targets.length || targets.some(story => !story || story.epic !== epic.id))
        error(epic.path, 'Epic goal must link to its member stories.');
      else if ((checkbox[1] !== ' ') !== targets.every(story => story.status === 'Done'))
        error(epic.path, 'Epic goal checkbox disagrees with story status.');
    }
  }
  const overviewPath = join(root, 'requirements/status-overview.md');
  const overview = documents.get(overviewPath);
  if (!overview) error(overviewPath, 'Missing derived status overview.');
  else {
    for (const status of statuses) {
      const row = overview
        .split('\n')
        .find(line => line.startsWith('|') && line.split('|')[1].trim().endsWith(` ${status}`));
      if (!row || Number(row.split('|')[2].trim()) !== report.storyCounts[status])
        error(overviewPath, `Count for ${status} disagrees with story YAML.`);
    }
    const total = overview.split('\n').find(line => /^\|\s*\*\*合计\*\*/.test(line));
    if (!total || Number(total.split('|')[2].replaceAll('*', '').trim()) !== report.total)
      error(overviewPath, 'Total disagrees with story YAML.');
    const indexed = new Map();
    for (const row of overview.matchAll(
      new RegExp(`^- (\\S+) \\[(${storyPrefix}-\\d{3})[^\\]\\n]*\\]\\(([^)]+)\\)`, 'gm')
    )) {
      if (indexed.has(row[2])) error(overviewPath, `Duplicate story index entry ${row[2]}.`);
      indexed.set(row[2], row);
      const story = stories.get(row[2]);
      if (!story || symbols[story.status] !== row[1] || resolve(dirname(overviewPath), row[3]) !== story.path)
        error(overviewPath, `Story index entry ${row[2]} disagrees with YAML/path.`);
    }
    for (const id of stories.keys()) if (!indexed.has(id)) error(overviewPath, `Missing story index entry ${id}.`);
  }
  for (const name of ['README.md', 'requirements/README.md', 'requirements/verification-report.md']) {
    const path = join(root, name);
    const text = documents.get(path) ?? '';
    for (const match of text.matchAll(/(\d+)\s+(?:条\s*)?(Done|In Progress|In Review|Backlog|Blocked)\b/g))
      if (Number(match[1]) !== report.storyCounts[match[2]])
        error(path, `Summary count for ${match[2]} disagrees with story YAML.`);
    for (const match of text.matchAll(/当前\s+(\d+)\s+条故事/g))
      if (Number(match[1]) !== report.total) error(path, 'Summary total disagrees with story YAML.');
  }
  let pinnedCommits;
  for (const [path, text] of documents) {
    const { candidates, frontmatterInvalid } = rxdbCandidates(text);
    if (frontmatterInvalid) error(path, 'Frontmatter is not valid YAML; its rxdb links cannot be checked.');
    for (const { url: candidate, line } of candidates) {
      const target = rxdbTarget(candidate);
      if (target === null) continue;
      let url = candidate;
      try {
        url = decodeURI(candidate);
      } catch {
        // 解不开的百分号编码按原样显示。
      }
      const at = `${path}:${line}`;
      const kind = classifyRxdbTarget(target);
      if (kind.kind === 'page') continue;
      if (kind.kind === 'unsupported') {
        error(at, `Link into aiao-io/rxdb is not a pinned file reference or an allowed page: ${url}.`);
        continue;
      }
      if (!/^[0-9a-f]{40}$/.test(kind.ref)) {
        error(at, `Link into aiao-io/rxdb must pin a full commit SHA: ${url}.`);
        continue;
      }
      if (pinnedCommits === undefined) pinnedCommits = await readPinnedCommits(root, error);
      if (pinnedCommits && !pinnedCommits.has(kind.ref))
        error(at, `Link into aiao-io/rxdb pins an unregistered commit ${kind.ref}: ${url}.`);
    }
  }
  for (const [path, text] of documents) {
    const copyDirectory = templateCopyDirectory.get(relative(root, path).replaceAll('\\', '/'));
    const base = copyDirectory === undefined ? dirname(path) : join(dirname(path), copyDirectory);
    for (const link of links(text)) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(link)) continue;
      if (path.endsWith('.template.md') && /(?:US-XXX|epic-XXX|对应文件)/.test(link)) continue;
      let destination, fragment;
      try {
        const [location, anchor] = link.split('#', 2);
        destination = resolve(base, decodeURIComponent(location.split('?')[0]) || path);
        fragment = anchor === undefined ? undefined : decodeURIComponent(anchor);
      } catch {
        error(path, `Malformed local link ${link}.`);
        continue;
      }
      // 别的仓库的文件只能用固定提交的 GitHub URL 引用，不认同级检出的相对路径。
      if (!within(repositoryRoot, destination)) {
        error(path, `Local link leaves the repository: ${link}.`);
        continue;
      }
      report.linksChecked++;
      let handle;
      try {
        handle = await open(destination, 'r');
        if (fragment && destination.endsWith('.md')) {
          report.anchorsChecked++;
          const target = documents.get(destination) ?? (await handle.readFile('utf8'));
          if (!anchors(target).has(fragment)) error(path, `Missing Markdown anchor ${link}.`);
        }
      } catch (failure) {
        if (failure.code !== 'ENOENT' && failure.code !== 'ENOTDIR') throw failure;
        error(path, `Broken local link ${link}.`);
      } finally {
        await handle?.close();
      }
    }
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const report = await auditRequirements(resolve(dirname(fileURLToPath(import.meta.url)), '..'), {
      namespace: 'MEDIA',
      templates: true
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.errors.length) process.exitCode = 1;
  } catch (error) {
    console.error('Requirements audit could not finish:', error.message);
    process.exitCode = 1;
  }
}
