import { createRequire } from 'node:module';
import { readFile, writeFile, mkdir, cp, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';

// A fixed adapter for the pinned production CommonJS releases, not a general bundler.
// All modules are static functions: no eval, environment injection or child process.
const require = createRequire(import.meta.url);
const root = (name) => dirname(require.resolve(`${name}/package.json`));
const modules = new Map([
  ['react', join(root('react'), 'cjs/react.production.js')],
  ['react-dom', join(root('react-dom'), 'cjs/react-dom.production.js')],
  ['react-dom/client', join(root('react-dom'), 'cjs/react-dom-client.production.js')],
  ['scheduler', join(root('scheduler'), 'cjs/scheduler.production.js')],
]);
for (const file of ['agenda.tsx', 'pdf.tsx', 'client.ts', 'campus.tsx', 'followup.tsx', 'development.tsx', 'files.tsx', 'nudges.tsx', 'app.tsx']) modules.set(`./${file.replace(/\.tsx?$/, '.js')}`, `web/${file}`);
for (const file of ['reminder-rules.ts', 'simulated-device.ts', 'nudge.ts']) modules.set(`../src/${file.replace(/\.ts$/, '.js')}`, `src/${file}`);
modules.set('./reminder-rules.js', 'src/reminder-rules.ts');
let output = '/* MUSE LOCAL. React/Scheduler MIT notices: /assets/licenses.txt */\n(()=>{\n"use strict";\nconst factories = {\n';
for (const [id, path] of modules) {
  const raw = await readFile(path, 'utf8');
  const code = path.startsWith('web/') || path.startsWith('src/') ? ts.transpileModule(raw, { fileName: path,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, jsx: ts.JsxEmit.React, esModuleInterop: true } }).outputText : raw;
  for (const match of code.matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
    if (!modules.has(match[1])) throw new Error('Web build contains an unlisted dependency');
  }
  output += `${JSON.stringify(id)}: function(module, exports, require) {\n${code}\n},\n`;
}
output += `};
const cache = Object.create(null);
function require(id) {
  if (!Object.hasOwn(factories, id)) throw new Error('Unknown web module');
  if (!cache[id]) { const module = { exports: {} }; cache[id] = module; factories[id](module, module.exports, require); }
  return cache[id].exports;
}
require('./app.js');
})();\n`;
await mkdir('dist/web', { recursive: true });
await writeFile('dist/web/app.js', output);
for (const file of ['index.html', 'styles.css', 'mark.svg']) await cp(`web/${file}`, `dist/web/${file}`);
await cp('src/fixtures', 'dist/fixtures', { recursive: true });
await cp('src/windows-phone-acl.ps1', 'dist/windows-phone-acl.ps1');
const pdfRoot = process.env.MUSE_PDFJS_PACKAGE_DIR
  ? resolve(process.env.MUSE_PDFJS_PACKAGE_DIR)
  : root('pdfjs-dist');
const pdfPackage = JSON.parse(await readFile(join(pdfRoot, 'package.json'), 'utf8'));
const manifest = JSON.parse(await readFile('package.json', 'utf8'));
if (pdfPackage.name !== 'pdfjs-dist' || pdfPackage.version !== manifest.dependencies['pdfjs-dist']) {
  throw new Error('The PDF.js build must match the pinned package');
}
const pdfFiles = new Map([
  ['pdf.mjs', 'build/pdf.min.mjs'],
  ['pdf/worker.mjs', 'build/pdf.worker.min.mjs'],
]);
for (const file of await readdir(join(pdfRoot, 'cmaps'))) {
  if (file.endsWith('.bcmap')) pdfFiles.set(`pdf/cmaps/${file}`, `cmaps/${file}`);
}
for (const file of await readdir(join(pdfRoot, 'standard_fonts'))) {
  if (file.endsWith('.pfb') || /^LiberationSans-[A-Za-z]+\.ttf$/.test(file)) pdfFiles.set(`pdf/standard_fonts/${file}`, `standard_fonts/${file}`);
}
for (const [target, source] of pdfFiles) {
  await mkdir(dirname(join('dist/web', target)), { recursive: true });
  await cp(join(pdfRoot, source), join('dist/web', target));
}
const fontSource = 'pdf/standard_fonts/liberation-fonts-1.07.4-source.tar.gz';
await cp('web/licenses/liberation-fonts-1.07.4-source.tar.gz', join('dist/web', fontSource));
await writeFile('dist/web/pdf-assets.json', JSON.stringify([...pdfFiles.keys(), fontSource]));
const pdfLicenses = await Promise.all(['LICENSE', 'cmaps/LICENSE', 'standard_fonts/LICENSE_FOXIT', 'standard_fonts/LICENSE_LIBERATION'].map(async (path) =>
  `PDF.js ${pdfPackage.version} · ${path}\n${await readFile(join(pdfRoot, path), 'utf8')}`));
const licenses = await Promise.all(['react', 'react-dom', 'scheduler'].map(async (name) => `${name}\n${await readFile(join(root(name), 'LICENSE'), 'utf8')}`));
const liberationSource = `Liberation Sans 1.07.4 corresponding source: /assets/${fontSource}\nSource archive from Debian's fonts-liberation 1.07.4 distribution.\nSHA-256: ad98b7498dc2992f7f0868f79b65ce4a720a3acdb63ab3f1f1cb6881117a5406`;
await writeFile('dist/web/licenses.txt', [...licenses, ...pdfLicenses, liberationSource].join('\n\n'));
