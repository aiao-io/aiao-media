const pattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** 只认 `v主.次.修订`，不接受预发布后缀。 */
export function parseVersion(text) {
  const match = pattern.exec(text ?? '');
  if (!match) throw new Error(`版本号要写成 v1.2.3，收到的是 ${text}`);
  return match.slice(1).map(Number);
}

/** 排序用：前一个旧就是负数。 */
export function compareVersions(left, right) {
  const [a, b] = [parseVersion(left), parseVersion(right)];
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

const bumps = {
  major: ([major]) => [major + 1, 0, 0],
  minor: ([major, minor]) => [major, minor + 1, 0],
  patch: ([major, minor, patch]) => [major, minor, patch + 1]
};

/** `major`、`minor`、`patch` 对应的下一个版本号；一个版本都没有时从 `v0.0.0` 算起。 */
export function nextVersion(current, bump) {
  if (!Object.hasOwn(bumps, bump)) throw new Error('要写 patch、minor、major，或者完整的版本号 v1.2.3');
  return `v${bumps[bump](parseVersion(current ?? 'v0.0.0')).join('.')}`;
}
