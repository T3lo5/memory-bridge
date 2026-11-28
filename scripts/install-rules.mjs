#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const MARK_START = '<!-- memory-bridge:start -->';
const MARK_END = '<!-- memory-bridge:end -->';
const SNIPPET = readFileSync(new URL('../AGENTS.snippet.md', import.meta.url), 'utf8').trim();

function parse(argv) {
  const options = { dir: process.cwd(), file: '', remove: false, dryRun: false, json: false };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--remove') options.remove = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--file' || arg === '-f') {
      options.file = argv[i + 1] || '';
      i += 1;
    }
    else if (arg.startsWith('--file=')) options.file = arg.slice('--file='.length);
    else if (arg.startsWith('-')) throw new Error(`opção desconhecida: ${arg}`);
    else positional.push(arg);
  }
  if (positional.length > 1) throw new Error('use no máximo um diretório de destino');
  if (positional[0]) options.dir = positional[0];
  options.file = options.file
    ? path.resolve(process.cwd(), options.file)
    : path.resolve(options.dir, 'AGENTS.md');
  return options;
}

function upsert(text) {
  const start = text.indexOf(MARK_START);
  const end = text.indexOf(MARK_END, start < 0 ? 0 : start);
  if (start >= 0 && end > start) {
    const next = text.slice(0, start) + SNIPPET + text.slice(end + MARK_END.length);
    return { text: next, action: next === text ? 'unchanged' : 'updated' };
  }
  const base = text.replace(/\s+$/, '');
  const next = (base ? `${base}\n\n` : '') + SNIPPET + '\n';
  return { text: next, action: 'created' };
}

function strip(text) {
  const start = text.indexOf(MARK_START);
  const end = text.indexOf(MARK_END, start < 0 ? 0 : start);
  if (start < 0 || end < start) return { text, action: 'unchanged' };
  const before = text.slice(0, start).replace(/[ \t]+$/, '');
  const after = text.slice(end + MARK_END.length).replace(/^[ \t]*\n/, '');
  const next = before && after ? `${before}\n${after}` : before || after;
  return { text: next, action: 'removed' };
}

try {
  const options = parse(process.argv.slice(2));
  const target = options.file;
  const original = existsSync(target) ? readFileSync(target, 'utf8') : '';
  const result = options.remove ? strip(original) : upsert(original);
  if (!options.dryRun && result.action !== 'unchanged') {
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, result.text, 'utf8');
  }
  const action = options.dryRun ? `dry:${result.action}` : result.action;
  if (options.json) console.log(JSON.stringify({ file: target, action }));
  else console.log(`${action} ${target}`);
} catch (error) {
  console.error(`install-rules: ${error?.message || error}`);
  process.exitCode = 2;
}
