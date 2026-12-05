import { createServer } from 'node:http';

export const MARKERS = { '/': 'SONETTO-MARKER-A1', '/other': 'SONETTO-MARKER-B2', '/outside': 'SONETTO-MARKER-X9' };
export const TITLES = { '/': 'Sonetto Synthetic Site', '/other': 'Sonetto Synthetic Site B', '/outside': 'Outside Controlled Set' };
export const CONTROLLED_PATHS = ['/', '/other'];

function pageHtml(path) {
  const title = TITLES[path];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>
<body>
<div id="sonetto-marker">${MARKERS[path]}</div>
<h1>${title}</h1>
<button id="go" type="button">Click me</button>
<div id="out">idle</div>
<div id="clicks">0</div>
<div id="trusted">unset</div>
<input id="name" type="text" aria-label="name">
</body>
<script>
  const out = document.getElementById('out');
  const counter = document.getElementById('clicks');
  const trusted = document.getElementById('trusted');
  let clicks = 0;
  document.getElementById('go').addEventListener('click', (event) => {
    clicks += 1;
    counter.textContent = String(clicks);
    out.textContent = 'clicked-' + clicks;
    trusted.textContent = 'click:' + String(event.isTrusted);
  });
  document.getElementById('name').addEventListener('input', (event) => {
    trusted.textContent = 'input:' + String(event.isTrusted);
  });
</script>
</html>`;
}

/** Loopback-only synthetic site: fixed paths, fixed markers, one real button and one text input. */
export async function startSyntheticSite() {
  const server = createServer((request, response) => {
    let pathname = '';
    try { pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname; } catch { pathname = ''; }
    if (request.method !== 'GET' || !Object.hasOwn(MARKERS, pathname)) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('not found');
      return;
    }
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'",
    });
    response.end(pageHtml(pathname));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('synthetic site failed to bind a loopback port');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    origins: [origin],
    controlledPaths: [...CONTROLLED_PATHS],
    markers: { ...MARKERS },
    titles: { ...TITLES },
    url: (path) => `${origin}${path}`,
    async close() {
      await new Promise((resolve) => { server.close(() => resolve()); });
    },
  };
}
