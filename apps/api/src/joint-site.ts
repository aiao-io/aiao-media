const hashedFile = /^\/admin\/(?:media\/)?[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/;
const codeFile = /\.(?:js|mjs|css|wasm|map)$/;

function withCache(response: Response, cache: string) {
  const headers = new Headers(response.headers);
  headers.set('cache-control', cache);
  return new Response(response.body, { status: response.status, headers });
}

/**
 * 联合部署的页面和静态文件，规则和自托管的入口一致（`deploy/self-sso-hosted/config.mjs` 的 `mediaSite`）。
 *
 * 安全响应头写在随产物发布的 `_headers` 里，静态资源服务自己会加上；这里只管地址和缓存。
 */
export async function serveSite(request: Request, assets: Pick<Fetcher, 'fetch'>): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/admin')
    return new Response(null, { status: 308, headers: { location: new URL('/admin/', url).href } });
  const page = (path: string) => assets.fetch(new Request(new URL(path, url), request));
  const file = await assets.fetch(request);
  const missing = file.status === 404;
  if (!url.pathname.startsWith('/admin/')) {
    const response = missing ? await page('/index.html') : file;
    return url.pathname === '/auth/callback' ? withCache(response, 'no-store') : response;
  }
  // 构建时名字里带上哈希的文件，内容变了名字就变，可以一直缓存
  if (!missing && hashedFile.test(url.pathname)) return withCache(file, 'public, max-age=31536000, immutable');
  // 换版以后旧页面还会来要旧脚本，没有就回 404：回首页的话浏览器会把它当成脚本执行
  if (!missing || codeFile.test(url.pathname)) return withCache(file, 'no-store');
  return withCache(await page('/admin/index.html'), 'no-store');
}
