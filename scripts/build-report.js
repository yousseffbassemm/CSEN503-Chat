#!/usr/bin/env node
/**
 * build-report.js — docs/REPORT.md → docs/REPORT.pdf (npm run report).
 *
 * Markdown is rendered with `marked`, styled with a fixed print stylesheet (A4, 11 pt body,
 * single spacing, 14 mm margins) and printed by headless Chrome/Chromium/Edge. The page count
 * is then verified with pdf-lib: the build FAILS if the report exceeds 3 pages, so nobody can
 * hand in a 4-page report by accident. Usage: npm run report [-- --input README.md --out x.pdf]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import { PDFDocument } from 'pdf-lib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const input = path.resolve(root, opt('input', 'docs/REPORT.md'));
const output = path.resolve(root, opt('out', 'docs/REPORT.pdf'));
const maxPages = Number(opt('max-pages', 3));

const CSS = `
@page { size: A4; margin: 13mm 14mm 13mm 14mm; }
html { font-size: 11pt; }
body { font-family: "Helvetica Neue", Helvetica, Arial, sans-serif; font-size: 11pt; line-height: 1.2; color: #111; margin: 0; }
h1 { font-size: 15pt; margin: 0 0 3pt; }
h2 { font-size: 12.5pt; margin: 7pt 0 2pt; padding-bottom: 1pt; border-bottom: 1px solid #999; break-after: avoid; }
h3 { font-size: 11pt; margin: 5pt 0 2pt; }
p { margin: 2pt 0; }
ul { margin: 1pt 0 2pt; padding-left: 13pt; }
li { margin: 0.5pt 0; }
li > ul { margin: 0; }
code { font-family: Menlo, Consolas, monospace; font-size: 9.5pt; }
table { border-collapse: collapse; margin: 3pt 0 3pt 13pt; font-size: 10pt; break-inside: avoid; }
th, td { border: 1px solid #bbb; padding: 1pt 5pt; text-align: left; vertical-align: top; }
th { background: #eee; }
td[align="right"], th[align="right"] { text-align: right; }
strong { font-weight: 700; }
.figs { display: flex; gap: 6pt; margin: 4pt 0; break-inside: avoid; }
.figs img { width: 49%; height: auto; border: 1px solid #ddd; }
`;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

const md = fs.readFileSync(input, 'utf8');
const html = `<!doctype html><html><head><meta charset="utf-8"><title>${path.basename(input)}</title><style>${CSS}</style></head><body>${marked.parse(md)}</body></html>`;
const htmlPath = output.replace(/\.pdf$/, '.html');
fs.writeFileSync(htmlPath, html);

const chrome = findChrome();
if (!chrome) {
  console.error(
    'No Chrome/Chromium/Edge found. Install one or set CHROME_PATH (or run: npx md-to-pdf docs/REPORT.md).',
  );
  process.exit(1);
}
execFileSync(
  chrome,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-pdf-header-footer',
    `--print-to-pdf=${output}`,
    `file://${htmlPath}`,
  ],
  { stdio: 'ignore' },
);
fs.rmSync(htmlPath);

const pdf = await PDFDocument.load(fs.readFileSync(output));
const pages = pdf.getPageCount();
console.log(`${path.relative(root, output)}: ${pages} page(s), A4, 11 pt body, single spacing`);
if (pages > maxPages) {
  console.error(
    `✗ Report has ${pages} pages — the limit is ${maxPages}. Condense the wording (do not shrink the font).`,
  );
  process.exit(1);
}
console.log(`✓ within the ${maxPages}-page limit`);
