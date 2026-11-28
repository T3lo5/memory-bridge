import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../src/config.mjs';
import { MemoryDB } from '../src/db.mjs';

function parseRecords(raw) {
  const text = raw.trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('JSON top-level não é array');
    return parsed;
  }
  if (text.startsWith('{') && !text.includes('\n')) {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed.memories)) return parsed.memories;
    if (Array.isArray(parsed.entries)) return parsed.entries;
    return [parsed];
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function mapScope(scope) {
  const value = String(scope || '').toLowerCase();
  if (value === 'global' || value === 'user') return 'global';
  if (value === 'session' || value === 'local') return 'session';
  if (value === 'agent') return 'agent';
  return 'project';
}

function normalize(record) {
  return {
    ...record,
    content: record.content ?? record.text ?? record.note ?? record.body ?? record.observation ?? '',
    key: record.key ?? record.k ?? undefined,
    type: record.type ?? 'fact',
    scope: mapScope(record.scope),
    project: record.project ?? record.project_id ?? record.origin ?? undefined,
    files: Array.isArray(record.files) ? record.files : [],
    created_at: record.created_at ?? record.createdAt ?? record.created ?? undefined,
    updated_at: record.updated_at ?? record.updatedAt ?? record.updated ?? undefined,
    uses: record.uses ?? record.hits ?? record.retrievals ?? 0,
    pins: record.pins ?? record.pinned ?? 0,
    stale: record.stale ?? 0,
    deleted_at: record.deleted_at ?? record.deletedAt ?? null,
  };
}

const [, , fileArg, ...flags] = process.argv;
if (!fileArg) {
  console.error('Uso: node scripts/import-memory7.mjs <arquivo.json|jsonl> [--db /caminho/memory-bridge.db]');
  process.exit(2);
}

const dbFlag = flags.indexOf('--db');
const dbPath = dbFlag >= 0 && flags[dbFlag + 1] ? resolve(flags[dbFlag + 1]) : config.dbPath;

try {
  const records = parseRecords(readFileSync(resolve(fileArg), 'utf8')).map(normalize);
  const db = new MemoryDB({
    dbPath,
    projectRoot: config.projectRoot,
    digestBudget: config.digestBudget,
    maxHits: config.maxHits,
    staleTtlMs: config.staleTtlMs,
  });
  const result = db.importRecords(records, 'memory7-import');
  console.log(JSON.stringify({ file: resolve(fileArg), dbPath, records: records.length, ...result }, null, 2));
  db.close();
} catch (error) {
  console.error('Falha na importação:', error?.message || error);
  process.exit(1);
}
