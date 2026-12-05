import { SaxesParser } from 'saxes';
import { AppError } from './errors.js';
import { readZip } from './safe-archive.js';

export type FileKind = 'pdf' | 'png' | 'jpeg' | 'docx' | 'xlsx' | 'pptx' | 'text' | 'unsupported';
export interface PreviewContent { mode: 'document' | 'table' | 'slides' | 'native' | 'unavailable'; paragraphs?: string[]; sheets?: { name: string; rows: string[][] }[]; slides?: string[][]; message: string }
interface XmlNode { name: string; attrs: Record<string, string>; text: string; children: XmlNode[] }
function parseXml(bytes: Buffer): XmlNode {
  if (bytes.length > 2 * 1024 * 1024) throw new AppError('preview_unavailable');
  const parser = new SaxesParser({ xmlns: true }), root: XmlNode = { name: 'root', attrs: {}, text: '', children: [] }, stack = [root];
  let count = 0;
  parser.on('doctype', () => { throw new AppError('preview_unavailable'); });
  parser.on('opentag', (tag) => {
    if (++count > 50000 || stack.length > 100) throw new AppError('preview_unavailable');
    const node: XmlNode = { name: tag.local, attrs: Object.fromEntries(Object.entries(tag.attributes).map(([key, attr]) => [key, typeof attr === 'string' ? attr : attr.value])), text: '', children: [] };
    stack.at(-1)!.children.push(node); stack.push(node);
  });
  parser.on('text', (text) => { stack.at(-1)!.text += text; });
  parser.on('cdata', (text) => { stack.at(-1)!.text += text; });
  parser.on('closetag', () => { stack.pop(); });
  parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close(); return root;
}
function nodes(root: XmlNode, name: string): XmlNode[] { return [...(root.name === name ? [root] : []), ...root.children.flatMap((child) => nodes(child, name))]; }
const textOf = (root: XmlNode): string => root.text + root.children.map(textOf).join('');
export function officePreview(bytes: Buffer, kind: 'docx' | 'xlsx' | 'pptx'): PreviewContent {
  const files = readZip(bytes, 8 * 1024 * 1024, 300);
  // Relationships are never followed. Embedded code and external content cannot execute.
  if (Object.keys(files).some((name) => /vbaProject|activeX|embeddings/i.test(name))) throw new AppError('preview_unavailable');
  const xml = (path: string) => { if (!files[path]) throw new AppError('preview_unavailable'); return parseXml(files[path]); };
  if (kind === 'docx') {
    const paragraphs = nodes(xml('word/document.xml'), 'p').map((p) => nodes(p, 't').map(textOf).join('')).filter(Boolean);
    if (!paragraphs.length) throw new AppError('preview_unavailable');
    return { mode: 'document', paragraphs, message: '文字预览。复杂排版、图表和批注请下载原件查看。' };
  }
  if (kind === 'pptx') {
    const paths = Object.keys(files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).sort((a, b) => Number(a.match(/slide(\d+)/)![1]) - Number(b.match(/slide(\d+)/)![1]));
    if (!paths.length || paths.length > 60) throw new AppError('preview_unavailable');
    return { mode: 'slides', slides: paths.map((path) => nodes(xml(path), 'p').map((p) => nodes(p, 't').map(textOf).join('')).filter(Boolean)), message: '幻灯片文字预览。布局、图片和动画请下载原件查看。' };
  }
  const shared = files['xl/sharedStrings.xml'] ? nodes(xml('xl/sharedStrings.xml'), 'si').map((si) => nodes(si, 't').map(textOf).join('')) : [];
  const names = nodes(xml('xl/workbook.xml'), 'sheet');
  const relations = nodes(xml('xl/_rels/workbook.xml.rels'), 'Relationship');
  if (!names.length || names.length > 20) throw new AppError('preview_unavailable');
  const sheets = names.map((sheet) => {
    const relation = relations.find((rel) => rel.attrs.Id === sheet.attrs['r:id']);
    if (!relation || relation.attrs.TargetMode === 'External') throw new AppError('preview_unavailable');
    const target = relation.attrs.Target!;
    const path = target.startsWith('/xl/') ? target.slice(1) : `xl/${target}`;
    if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(path)) throw new AppError('preview_unavailable');
    const rows = nodes(xml(path), 'row'); if (rows.length > 500) throw new AppError('preview_unavailable');
    return { name: sheet.attrs.name || '工作表', rows: rows.map((row) => {
      const values: string[] = [];
      for (const cell of nodes(row, 'c')) {
        const ref = /^([A-Z]{1,3})[1-9]\d*$/.exec(cell.attrs.r || ''); if (!ref) throw new AppError('preview_unavailable');
        const column = [...ref[1]!].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0) - 1;
        if (column >= 100 || values[column] !== undefined) throw new AppError('preview_unavailable');
        const raw = nodes(cell, 'v').map(textOf).join('');
        // Show cached values only. Formulas, links and macros are never evaluated.
        values[column] = cell.attrs.t === 's' ? shared[Number(raw)] ?? '' : cell.attrs.t === 'inlineStr' ? nodes(cell, 't').map(textOf).join('') : raw;
      }
      return Array.from({ length: values.length }, (_, i) => values[i] ?? '');
    }) };
  });
  return { mode: 'table', sheets, message: '表格内容预览，公式仅显示文件内已有结果。样式、图表和重新计算请用原件查看。' };
}

export function detectFile(name: string, bytes: Buffer): FileKind {
  const extension = name.split('.').at(-1)?.toLowerCase();
  if (extension === 'pdf' && /^%PDF-\d\.\d/.test(bytes.subarray(0, 8).toString('ascii')) && bytes.subarray(-1024).toString('ascii').includes('%%EOF')) return 'pdf';
  if (extension === 'png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (['jpg', 'jpeg'].includes(extension!) && bytes[0] === 255 && bytes[1] === 216 && bytes.at(-2) === 255 && bytes.at(-1) === 217) return 'jpeg';
  if (['docx', 'xlsx', 'pptx'].includes(extension!) && bytes.readUInt16LE(0) === 0x4b50) {
    const files = readZip(bytes, 8 * 1024 * 1024, 300);
    const expected = { docx: 'word/document.xml', xlsx: 'xl/workbook.xml', pptx: 'ppt/presentation.xml' }[extension as 'docx' | 'xlsx' | 'pptx'];
    if (!files['[Content_Types].xml'] || !files[expected]) throw new AppError('file_type_mismatch');
    return extension as 'docx' | 'xlsx' | 'pptx';
  }
  if (['txt', 'md', 'json', 'html'].includes(extension!)) { new TextDecoder('utf8', { fatal: true }).decode(bytes); return 'text'; }
  if (['doc', 'xls', 'ppt'].includes(extension!)) return 'unsupported';
  throw new AppError('file_type_mismatch');
}
export const FILE_MIMES: Record<FileKind, string> = { pdf: 'application/pdf', png: 'image/png', jpeg: 'image/jpeg', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', text: 'text/plain; charset=utf-8', unsupported: 'application/octet-stream' };
