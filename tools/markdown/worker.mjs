// The explicitly listed HTML and Markdown types compete by quality, then by their order in Accept.
function prefersMarkdown(accept) {
  let bestQuality = 0;
  let selected = '';
  for (const item of (accept || '').toLowerCase().split(',')) {
    const [mediaType, ...params] = item.trim().split(';');
    const type = mediaType.trim();
    if (type !== 'text/html' && type !== 'text/markdown') continue;
    const q = params
      .map((part) => part.trim())
      .find((part) => part.startsWith('q='))
      ?.slice(2);
    const parsed = q && Number.isFinite(Number(q)) ? Number(q) : 1;
    const quality = Math.trunc(Math.min(parsed, 1) * 1000);
    if (quality > bestQuality) {
      selected = type;
      bestQuality = quality;
    }
  }
  return selected === 'text/markdown';
}

function varyByAccept(headers) {
  const vary = (headers.get('vary') || '')
    .toLowerCase()
    .split(',')
    .map((value) => value.trim());
  if (!vary.includes('*') && !vary.includes('accept')) headers.append('Vary', 'Accept');
}

function htmlVariant(response, alternate) {
  const result = new Response(response.body, response);
  varyByAccept(result.headers);
  if (response.ok) result.headers.append('Link', '<' + alternate + '>; rel="alternate"; type="text/markdown"');
  return result;
}

function markdownVariant(source, asset, method) {
  const headers = new Headers(source.headers);
  for (const name of [
    'Content-Length',
    'Content-Encoding',
    'Content-Range',
    'Transfer-Encoding',
    'ETag',
    'Last-Modified',
    'Accept-Ranges',
  ]) {
    headers.delete(name);
  }
  varyByAccept(headers);
  headers.set('Content-Type', 'text/markdown; charset=utf-8');
  if (method === 'GET' && !headers.has('Content-Signal')) {
    headers.set('Content-Signal', 'ai-train=yes, search=yes, ai-input=yes');
  }
  // A fresh stream also prevents workerd from reintroducing the asset's known Content-Length.
  const body = asset.body?.pipeThrough(new TransformStream()) ?? null;
  return new Response(body, { status: source.status, headers });
}

export function siteWorker(routes) {
  const pages = new Set(routes);
  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);

      const path = url.pathname;
      if (path.startsWith('/_markdown/')) return new Response(null, { status: 404 });
      const suffix = '/index.md';
      const direct = path.endsWith(suffix);
      const route = (direct ? path.slice(0, -suffix.length) : path.replace(/\/$/, '')) || '/';
      if (direct && !pages.has(route)) return new Response(null, { status: 404 });
      if (direct && !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
      if (!pages.has(route) || !['GET', 'HEAD'].includes(request.method)) return original(request, env, ctx);
      const alternate = (route === '/' ? '' : route) + suffix;
      if (!direct && !prefersMarkdown(request.headers.get('accept'))) {
        return htmlVariant(await original(request, env, ctx), alternate);
      }

      // Only a successful HTML response is eligible. Preserve the request's origin, credentials and locale.
      const headers = new Headers(request.headers);
      for (const name of ['Range', 'If-Range', 'If-None-Match', 'If-Modified-Since', 'If-Match', 'If-Unmodified-Since']) {
        headers.delete(name);
      }
      headers.set('Accept', 'text/html');
      const init = { method: request.method, headers };
      if (direct) url.pathname = route;
      let source = await original(new Request(url, init), env, ctx);
      if (direct && source.status >= 300 && source.status < 400 && source.headers.has('Location')) {
        const target = new URL(source.headers.get('Location'), url);
        if (target.origin === url.origin && target.pathname === route + '/') {
          await source.body?.cancel();
          source = await original(new Request(target, init), env, ctx);
        }
      }
      if (source.status !== 200 || !/^text\/html(?:\s*;|$)/i.test(source.headers.get('Content-Type') || '')) return source;

      url.pathname = '/_markdown' + alternate;
      const asset = await env.ASSETS.fetch(new Request(url, { method: request.method }));
      if (asset.status !== 200 || /^text\/html\b/i.test(asset.headers.get('content-type') || '')) {
        await asset.body?.cancel();
        if (!direct) return htmlVariant(source, alternate);
        await source.body?.cancel();
        return new Response(null, { status: 404 });
      }
      await source.body?.cancel();
      return markdownVariant(source, asset, request.method);
    },
  };
}

function original(request, env) {
  return env.ASSETS.fetch(request);
}
