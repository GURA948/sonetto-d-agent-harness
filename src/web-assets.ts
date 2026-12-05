import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';

const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/assets/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/assets/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/assets/mark.svg', ['mark.svg', 'image/svg+xml']],
  ['/assets/licenses.txt', ['licenses.txt', 'text/plain; charset=utf-8']],
]);

const PDF_MIME = new Map([
  ['mjs', 'text/javascript; charset=utf-8'],
  ['bcmap', 'application/octet-stream'],
  ['pfb', 'application/octet-stream'],
  ['ttf', 'font/ttf'],
  ['gz', 'application/gzip'],
]);
const pdfAssets = readFile(new URL('./web/pdf-assets.json', import.meta.url), 'utf8')
  .then((data) => new Set<string>(JSON.parse(data) as string[]))
  .catch(() => new Set<string>());

/** Exact public allowlist: never serve a caller-supplied path, source, config or data file. */
export async function webAsset(path: string, method: string | undefined, response: ServerResponse): Promise<boolean> {
  if (!['GET', 'HEAD'].includes(method || '')) return false;
  let asset = ASSETS.get(path);
  if (!asset && (path === '/assets/pdf.mjs' || path.startsWith('/assets/pdf/'))) {
    const relative = path.slice('/assets/'.length);
    const mime = PDF_MIME.get(relative.split('.').at(-1) || '');
    if (mime && (await pdfAssets).has(relative)) asset = [relative, mime];
  }
  if (!asset) return false;
  const content = await readFile(new URL(`./web/${asset[0]}`, import.meta.url));
  response.statusCode = 200;
  response.setHeader('Content-Type', asset[1]!);
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self'; frame-src 'self'; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'");
  if (asset[1] === 'application/gzip') response.setHeader('Content-Disposition', 'attachment');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Frame-Options', 'DENY');
  response.end(method === 'HEAD' ? undefined : content);
  return true;
}
