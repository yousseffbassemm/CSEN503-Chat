/**
 * output.js — writes benchmark results (JSON + CSV) and figures (SVG) into docs/.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toCsv } from './stats.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const RESULTS = path.join(ROOT, 'docs', 'results');
export const FIGURES = path.join(ROOT, 'docs', 'figures');

/** Hardware/software context stored with every result (numbers are meaningless without it). */
export function environment() {
  return {
    date: new Date().toISOString(),
    node: process.version,
    os: `${os.type()} ${os.release()} (${os.arch()})`,
    cpu: os.cpus()[0]?.model ?? 'unknown',
    cores: os.cpus().length,
    memGB: Math.round(os.totalmem() / 1073741824),
  };
}

export function writeResult(name, data, csvRows) {
  fs.mkdirSync(RESULTS, { recursive: true });
  fs.writeFileSync(
    path.join(RESULTS, `${name}.json`),
    JSON.stringify({ environment: environment(), ...data }, null, 2),
  );
  if (csvRows?.length) fs.writeFileSync(path.join(RESULTS, `${name}.csv`), toCsv(csvRows));
  console.log(`  → docs/results/${name}.json${csvRows?.length ? ` (+ .csv)` : ''}`);
}

export function writeFigure(name, svg) {
  fs.mkdirSync(FIGURES, { recursive: true });
  fs.writeFileSync(path.join(FIGURES, `${name}.svg`), svg);
  console.log(`  → docs/figures/${name}.svg`);
}
