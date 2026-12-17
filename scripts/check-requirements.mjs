import { decodeHTML } from 'entities';
import { open, readFile, readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseDocument } from 'yaml';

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
 * 平台故事（rx:US-XXX）在 aiao-io/aiao（0.0.30 起；之前在 aiao-io/rxdb）。本仓库只镜像一份按固定提交生成的索引，
 * 能力引用对照它校验：id、路径与固定提交 URL 三者一致的条目才算存在。
 */
/**
 * 钉 SHA 门禁：需求文档（含模板、frontmatter、代码块）里出现的每一处指向平台仓库（`aiao-io/aiao` 与迁移前的
 * `aiao-io/rxdb`）的 `github.com` 或 `raw.githubusercontent.com` 地址都检查，不论写法，也不论 GitHub 是否把它渲染成链接。
 * 不模拟渲染（解析器和 GitHub 总有对不上的边角，每一处都是漏判），而是在原文上做严格的超集扫描、判不了就报错。
 *
 * 预处理逐行进行（行号不变），只在副本上扫描，报错显示原文：解码 HTML 字符实体（命名与数字，含不带分号的历史写法），
 * `\` 换成 `/`，`%XX` 里属于字母、数字与 `-._~` 的解码回原字符。
 */
const htmlEntity = /&(?:#\d+;?|#x[0-9a-f]+;?|[a-z][a-z0-9]*;?)/iy;
const unreservedCharacter = /^[A-Za-z0-9\-._~]$/;

/**
 * 预处理一行。
 *
 * @returns {{ text: string, origin: number[] }} text 是处理后的副本；origin[i] 是 text[i] 在原行里的位置
 */
function preprocessLine(line) {
  let text = '';
  const origin = [];
  for (let index = 0; index < line.length;) {
    htmlEntity.lastIndex = index;
    const entity = line[index] === '&' ? htmlEntity.exec(line) : null;
    const decoded = entity ? decodeHTML(entity[0]) : null;
    if (entity && decoded !== entity[0]) {
      for (const character of decoded) {
        text += character;
        origin.push(index);
      }
      index += entity[0].length;
      continue;
    }
    text += line[index] === '\\' ? '/' : line[index];
    origin.push(index);
    index++;
  }
  let result = '';
  const resultOrigin = [];
  for (let index = 0; index < text.length;) {
    const escape = /^%[0-9a-f]{2}$/i.test(text.slice(index, index + 3)) ? text.slice(index, index + 3) : null;
    const character = escape ? String.fromCharCode(Number.parseInt(escape.slice(1), 16)) : null;
    if (character && unreservedCharacter.test(character)) {
      result += character;
      resultOrigin.push(origin[index]);
      index += 3;
      continue;
    }
    result += text[index];
    resultOrigin.push(origin[index]);
    index++;
  }
  return { text: result, origin: resultOrigin };
}

/** 主机前面不能紧挨的字符（排除 notgithub.com、gist.github.com 这类）与仓库名字符（排除 rxdb-test、aiao-media、rxdb.git）。 */
const hostNeighbour = /^[a-z0-9.-]$/;
const repositoryCharacter = /^[a-z0-9._-]$/;
/**
 * 路径段的边界字符：`/`、空白、`?`、`#` 与 ASCII 定界符 ``< > " ' ` ( ) [ ] { } |``。段里其余字符（含非 ASCII 字符与 `%`）
 * 都属于这一段，不在非 ASCII 字符处截断：`pull/275，已合并` 的第 2 段是 `275，已合并`，和 GitHub 渲染出的坏链接一致。
 */
const segmentBoundary = /^[\s/?#<>"'`()[\]{}|]$/;
const platformHosts = ['raw.githubusercontent.com', 'github.com'];
/** 平台仓库：现在的 aiao-io/aiao 与迁移前的 aiao-io/rxdb（历史链接仍指向它）。 */
export const platformRepositories = ['aiao-io/aiao', 'aiao-io/rxdb'];
const platformRepositoryNames = platformRepositories.map(repository => repository.slice('aiao-io/'.length));

/** 跳过连续的 `/`（GitHub 对 `aiao-io//rxdb`、`rxdb//blob` 照样返回 200），返回下一个非 `/` 的位置。 */
const skipSlashes = (text, position) => {
  while (text[position] === '/') position++;
  return position;
};

/** 逐段百分号解码；解不开的段保留原样（它不会等于固定的页面名、数字或 SHA，判定照样失败）。 */
const decodeSegment = segment => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * 找出一行（预处理后的副本）里每一处主机加平台仓库名：按位置逐个独立查找（indexOf，不用正则切 token），
 * 一处不会吞掉另一处。协议有无都算。
 *
 * @returns {{ host: string, repository: string, start: number, end: number, segments: string[], next: string | undefined }[]}
 *   repository 是 `aiao-io/<名>`；start 含紧挨着的协议；end 是读完路径段的位置；next 是停下处的字符
 */
function platformOccurrences(text) {
  const lower = text.toLowerCase();
  const occurrences = [];
  for (const host of platformHosts) {
    for (let at = lower.indexOf(host); at !== -1; at = lower.indexOf(host, at + 1)) {
      let start = host === 'github.com' && at >= 4 && lower.startsWith('www.', at - 4) ? at - 4 : at;
      if (start > 0 && hostNeighbour.test(lower[start - 1])) continue;
      // owner、repo 之间允许多个斜杠：github.com/+aiao-io/+aiao。
      let position = at + host.length;
      if (text[position] !== '/') continue;
      position = skipSlashes(text, position);
      if (!lower.startsWith('aiao-io', position)) continue;
      position += 'aiao-io'.length;
      if (text[position] !== '/') continue;
      position = skipSlashes(text, position);
      const name = platformRepositoryNames.find(
        candidate =>
          lower.startsWith(candidate, position) &&
          !(position + candidate.length < lower.length && repositoryCharacter.test(lower[position + candidate.length]))
      );
      if (!name) continue;
      position += name.length;
      // 读路径段：连续的 `/` 折叠成一个分隔，段一直读到边界字符为止。
      const segments = [];
      while (text[position] === '/') {
        position = skipSlashes(text, position);
        const begin = position;
        while (position < text.length && !segmentBoundary.test(text[position])) position++;
        if (position > begin) segments.push(decodeSegment(text.slice(begin, position)));
      }
      for (const scheme of ['https://', 'http://', '//'])
        if (lower.slice(Math.max(0, start - scheme.length), start) === scheme) {
          start -= scheme.length;
          break;
        }
      occurrences.push({ host, repository: `aiao-io/${name}`, start, end: position, segments, next: text[position] });
    }
  }
  return occurrences.sort((left, right) => left.start - right.start);
}

const digits = /^\d+$/;
const fullSha = /^[0-9a-f]{40}$/;
/**
 * 不指向文件内容、因而不需要钉提交的平台仓库页面。段数写死，子页按白名单：`pull/<N>` 后面只允许 `files`、`checks`、
 * `commits` 与 `commits/<40 位 SHA>`，`actions/runs/<N>` 后面只允许 `job/<N>` 与 `attempts/<N>`。
 */
const platformPage = [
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
 * 判定一处出现（fail closed）：仓库根放行；任何一段是 `.` 或 `..` 报错（点段伪装）；blob / tree / raw / blame
 * 与 raw.githubusercontent.com 是文件引用，返回它钉的 ref；放行页面放行；其余一律「无法识别」。
 *
 * @returns {{ kind: 'root' | 'page' | 'dot' | 'unsupported' } | { kind: 'file', ref: string }}
 */
function judgePlatformOccurrence({ host, segments, next }) {
  const raw = host === 'raw.githubusercontent.com';
  // 没有路径段是仓库根；raw 主机上 `/` 后面紧跟 `<` 是模板占位符的 ref，不算仓库根。
  if (segments.length === 0 && !(raw && next === '<')) return { kind: 'root' };
  const path = segments;
  if (segments.some(segment => segment === '.' || segment === '..')) return { kind: 'dot' };
  const lower = path.map(segment => segment.toLowerCase());
  if (raw) return { kind: 'file', ref: lower[0] ?? '' };
  if (['blob', 'tree', 'raw', 'blame'].includes(lower[0])) return { kind: 'file', ref: lower[1] ?? '' };
  return platformPage.some(matches => matches(lower)) ? { kind: 'page' } : { kind: 'unsupported' };
}

const pinHint = 'Pin a commit registered in requirements/external/pinned-commits.json, or link an allowed page.';
const registerHint =
  'Register it with its repository in requirements/external/pinned-commits.json, or pin a registered commit.';
const dotHint = 'Write the resolved path without "." or ".." segments.';
const pageHint =
  'Link files at a registered commit; allowed pages are the repository root, pull/<N>, issues/<N>, commit/<SHA> and actions/runs/<N>. ' +
  'If text follows the URL without a space (GitHub then makes it part of the link), add a space after the URL.';

export const platformStoryIndexPath = 'requirements/external/rx-platform-stories.json';
/**
 * 登记过的平台仓库固定提交。需求文档里指向平台仓库的链接必须钉其中之一，且登记的仓库与链接的仓库相同：
 * 钉 40 位 SHA 只证明链接不会漂移，登记才证明这个提交是有意引用的（发版 tag、读取模板的那次 main 等）。
 * CI 里没有平台仓库的检出，链接的路径不核实。
 */
export const pinnedCommitRegistryPath = 'requirements/external/pinned-commits.json';

/**
 * 读登记表：`[{ repository: 'aiao-io/aiao' | 'aiao-io/rxdb', commit: <40 位小写十六进制>, source: <为什么引用它> }]`。
 *
 * @returns {Promise<Set<string> | null>} `<仓库>@<提交>` 的集合；读不到或不是数组时报错并返回 null
 */
async function readPinnedCommits(root, error) {
  const path = join(root, pinnedCommitRegistryPath);
  let entries;
  try {
    entries = JSON.parse(await readFile(path, 'utf8'));
  } catch (failure) {
    if (failure.code !== 'ENOENT' && !(failure instanceof SyntaxError)) throw failure;
    error(path, 'Missing pinned commit registry (unreadable or invalid JSON).');
    return null;
  }
  if (!Array.isArray(entries)) {
    error(path, 'Missing pinned commit registry (expected an array).');
    return null;
  }
  const result = new Set();
  for (const entry of entries) {
    const commit = entry?.commit;
    const key = `${entry?.repository}@${commit}`;
    const valid =
      platformRepositories.includes(entry?.repository) &&
      /^[0-9a-f]{40}$/.test(commit ?? '') &&
      typeof entry.source === 'string' &&
      entry.source.trim() !== '';
    if (!valid) error(path, `Invalid pinned commit entry ${key}.`);
    else if (result.has(key)) error(path, `Duplicate pinned commit ${key}.`);
    else result.add(key);
  }
  return result;
}
const platformStoryUrl = /^https:\/\/github\.com\/aiao-io\/aiao\/blob\/[0-9a-f]{40}\/(requirements\/stories\/.+\.md)$/;
async function readPlatformStoryIndex(root, error) {
  const path = join(root, platformStoryIndexPath);
  let entries;
  try {
    entries = JSON.parse(await readFile(path, 'utf8'));
  } catch (failure) {
    if (failure.code !== 'ENOENT' && !(failure instanceof SyntaxError)) throw failure;
    error(path, 'Missing platform story index (unreadable or invalid JSON).');
    return null;
  }
  if (!Array.isArray(entries)) {
    error(path, 'Missing platform story index (expected an array).');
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
    if (!valid) error(path, `Invalid platform story index entry ${id}.`);
    else if (result.has(id)) error(path, `Duplicate platform story index entry ${id}.`);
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
      if (!/^rx:US-\d{3}$/.test(capability.ref ?? '')) {
        error(story.path, 'Invalid capability reference.');
        continue;
      }
      if (!platformStories?.has(capability.ref.slice('rx:'.length)))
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
    const template = path.endsWith('.template.md');
    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
      const { text: copy, origin } = preprocessLine(line);
      for (const occurrence of platformOccurrences(copy)) {
        const at = `${path}:${index + 1}`;
        const snippet = line.slice(
          origin[occurrence.start],
          occurrence.end < copy.length ? origin[occurrence.end] : line.length
        );
        const verdict = judgePlatformOccurrence(occurrence);
        const into = `Link into ${occurrence.repository}`;
        if (verdict.kind === 'root' || verdict.kind === 'page') continue;
        if (verdict.kind === 'dot') {
          error(at, `${into} has a "." or ".." path segment: ${snippet}. ${dotHint}`);
          continue;
        }
        if (verdict.kind === 'unsupported') {
          error(at, `${into} is not a pinned file reference or an allowed page: ${snippet}. ${pageHint}`);
          continue;
        }
        // 只有模板允许 ref 写成占位符：`<…>`（读段时停在 `<`，ref 为空）或含 XXX。
        if (template && ((verdict.ref === '' && copy[occurrence.end] === '<') || /xxx/i.test(verdict.ref))) continue;
        if (!fullSha.test(verdict.ref)) {
          error(at, `${into} must pin a full commit SHA: ${snippet}. ${pinHint}`);
          continue;
        }
        if (pinnedCommits === undefined) pinnedCommits = await readPinnedCommits(root, error);
        if (pinnedCommits && !pinnedCommits.has(`${occurrence.repository}@${verdict.ref}`))
          error(at, `${into} pins an unregistered commit ${verdict.ref}: ${snippet}. ${registerHint}`);
      }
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
