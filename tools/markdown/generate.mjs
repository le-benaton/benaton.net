import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import domino from '@mixmark-io/domino';
import TurndownService from 'turndown';
import gfm from 'turndown-plugin-gfm';

const [root, origin, entry] = process.argv.slice(2);
const pages = new Set();
const converter = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
converter.use(gfm.strikethrough);
converter.addRule('heading', {
  filter: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
  replacement: (content, node) =>
    '\n\n' + '#'.repeat(Number(node.nodeName.slice(1))) + ' ' + content.trim().replace(/\s*\n\s*/g, ' ') + '\n\n',
});

// CommonMark cannot open emphasis between a word character and punctuation (e.g. 日本語**〜詳細).
converter.addRule('emphasisBesidePunctuation', {
  filter: (node) => {
    if (!['B', 'STRONG', 'I', 'EM'].includes(node.nodeName)) return false;
    const value = node.textContent;
    return (
      (/^[\p{P}\p{S}]/u.test(value) && /[\p{L}\p{N}]$/u.test(node.previousSibling?.textContent || '')) ||
      (/[\p{P}\p{S}]$/u.test(value) && /^[\p{L}\p{N}]/u.test(node.nextSibling?.textContent || ''))
    );
  },
  replacement: (content, node) => {
    const tag = ['B', 'STRONG'].includes(node.nodeName) ? 'strong' : 'em';
    return '<' + tag + '>' + content + '</' + tag + '>';
  },
});

// GFM has one physical line per row and no merged cells. Repeat a spanning row label in each affected row.
converter.addRule('table', {
  filter: 'table',
  replacement: (_, table) => {
    const rows = Array.from(table.rows);
    if (!rows.length) return '';
    const grid = rows.map(() => []);
    for (const [index, row] of rows.entries()) {
      let column = 0;
      for (const cell of Array.from(row.cells)) {
        while (grid[index][column] !== undefined) column++;
        const value = converter
          .turndown(cell)
          .trim()
          .replace(/\s*\n\s*/g, '<br>')
          .replace(/\|/g, '\\|');
        const width = Math.min(1000, Math.max(1, parseInt(cell.getAttribute('colspan'), 10) || 1));
        const rowSpan = parseInt(cell.getAttribute('rowspan'), 10);
        const end = rowSpan === 0 ? rows.length : Math.min(rows.length, index + Math.max(1, rowSpan || 1));
        for (let r = index; r < end && rows[r].parentNode === row.parentNode; r++) {
          grid[r][column] = value;
          for (let c = 1; c < width; c++) grid[r][column + c] = '';
        }
        column += width;
      }
    }
    const columns = Math.max(...grid.map((row) => row.length));
    if (!columns) return '';
    const header = rows[0].parentNode.nodeName === 'THEAD' || Array.from(rows[0].cells).every((cell) => cell.localName === 'th');
    if (!header) grid.unshift([]);
    grid.splice(1, 0, Array(columns).fill('---'));
    const lines = grid.map((row) => '| ' + Array.from({ length: columns }, (_, i) => row[i] || '').join(' | ') + ' |');
    const caption = table.querySelector('caption');
    if (caption) lines.unshift(converter.turndown(caption), '');
    return '\n\n' + lines.join('\n') + '\n\n';
  },
});
converter.addRule('definition', {
  filter: ['dt', 'dd', 'summary', 'figcaption'],
  replacement: (content) => '\n\n' + content.trim() + '\n\n',
});

// A link wrapping a whole card cannot contain block-level Markdown inside its label.
converter.addRule('linkedCard', {
  filter: (node) =>
    node.nodeName === 'A' && node.hasAttribute('href') && !!node.querySelector('h1,h2,h3,h4,h5,h6,p,ul,ol,figure,figcaption'),
  replacement: (content, node) => '\n\n' + content.trim() + '\n\n<' + node.getAttribute('href') + '>\n\n',
});

function publicUrl(value, base) {
  try {
    const url = new URL(value, base);
    return ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

const maxHtmlBytes = 6 * 1024 * 1024;
function convert(bytes, page) {
  const html = new TextDecoder().decode(bytes.subarray(0, maxHtmlBytes), { stream: bytes.length > maxHtmlBytes });
  const doc = domino.createDocument(html);
  if (doc.querySelector('meta[http-equiv="refresh" i]')) return null;
  const meta = (selector) => doc.querySelector(selector)?.getAttribute('content')?.trim();
  const pageUrl = new URL(page || '/', origin);
  const base = new URL(doc.querySelector('base[href]')?.getAttribute('href') || pageUrl.href, pageUrl);
  const frontmatter = Object.entries({
    title: meta('meta[name="title" i]') || meta('meta[property="og:title" i]'),
    description: meta('meta[name="description" i]') || meta('meta[property="og:description" i]'),
    image: meta('meta[property="og:image" i]'),
  }).filter(([, value]) => value);
  const structured = Array.from(doc.querySelectorAll('script[type="application/ld+json"]'), (tag) => tag.textContent.trim()).filter(
    Boolean,
  );
  const body = doc.body;
  for (const frame of Array.from(body.querySelectorAll('iframe[title][src]'))) {
    const href = publicUrl(frame.getAttribute('src'), base);
    if (href) {
      const link = doc.createElement('a');
      link.href = href;
      link.textContent = frame.getAttribute('title');
      frame.parentNode.replaceChild(link, frame);
    }
  }
  const noise =
    'head, header, footer, script, style, noscript, template, nav, [role="navigation"], dialog:not([open]), svg, iframe, input, textarea, select, ion-icon';
  for (const node of Array.from(body.querySelectorAll(noise))) node.remove();
  for (const link of Array.from(body.querySelectorAll('a[href], img[src]'))) {
    const attr = link.localName === 'img' ? 'src' : 'href';
    const value = publicUrl(link.getAttribute(attr), base);
    if (value) link.setAttribute(attr, value);
    else link.removeAttribute(attr);
  }
  if (!body.textContent.trim()) throw new Error('Missing prerendered content: ' + pageUrl);
  const markdown = converter.turndown(body).trim();
  if (!markdown) throw new Error('Empty Markdown: ' + pageUrl);
  const blocks = [];
  if (frontmatter.length) blocks.push(['---', ...frontmatter.map(([k, v]) => k + ': ' + JSON.stringify(v)), '---'].join('\n'));
  blocks.push(markdown);
  if (structured.length) blocks.push(['```json', ...structured, '```'].join('\n'));
  return blocks.join('\n\n') + '\n';
}

async function visit(directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (/^(?:[._]|404(?:\.html)?$)/.test(item.name) || ['assets', 'index.csr.html'].includes(item.name)) continue;
    const file = join(directory, item.name);
    if (item.isDirectory()) {
      await visit(file);
      continue;
    }
    if (!item.name.endsWith('.html')) continue;
    const path = '/' + relative(root, file).split(sep).join('/');
    const route = path.replace(/(?:\/index)?\.html$/, '').replace(/\/$/, '') || '/';
    const markdown = convert(await readFile(file), path.endsWith('/index.html') ? route.replace(/\/?$/, '/') : route);
    if (markdown === null) continue;
    const asset = join(root, '_markdown', route, 'index.md');
    await mkdir(dirname(asset), { recursive: true });
    await writeFile(asset, markdown);
    pages.add(new URL(route, origin).pathname);
  }
}

await visit(root);
if (!pages.has('/')) throw new Error('Missing Markdown for home page');
const sitemap = await readFile(join(root, 'sitemap.xml'), 'utf8').catch((error) => {
  if (error.code !== 'ENOENT') throw error;
  return '';
});
for (const [, loc] of sitemap.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)) {
  const url = new URL(loc);
  if (url.origin === origin && !pages.has(url.pathname.replace(/\/$/, '') || '/'))
    throw new Error('Missing Markdown for sitemap URL: ' + loc);
}
// Bundle the route list with this deployment. An unknown URL must never select a SPA fallback as Markdown.
await mkdir(dirname(entry), { recursive: true });
let worker = relative(dirname(resolve(entry)), fileURLToPath(new URL('./worker.mjs', import.meta.url)))
  .split(sep)
  .join('/');
if (!worker.startsWith('.')) worker = './' + worker;
await writeFile(
  entry,
  'import { siteWorker } from ' + JSON.stringify(worker) + ';\nexport default siteWorker(' + JSON.stringify([...pages].sort()) + ');\n',
);
console.log('Generated Markdown for ' + pages.size + ' public pages at ' + origin);
