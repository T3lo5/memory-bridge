#!/usr/bin/env node
import { config } from '../src/config.mjs';
import { MemoryDB } from '../src/db.mjs';

const argv = process.argv.slice(2);

function valueOf(name) {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0) return argv[index + 1] || '';
  const prefixed = argv.find((arg) => arg.startsWith(`--${name}=`));
  return prefixed ? prefixed.slice(name.length + 3) : '';
}

const fromArg = valueOf('from');
const toArg = valueOf('to');
const apply = argv.includes('--apply');
const asJson = argv.includes('--json');

if (!fromArg) {
  console.error('Uso: node scripts/migrate-project.mjs --from <path|id> [--to <path|id>] [--apply] [--json]');
  process.exit(2);
}

const db = new MemoryDB({
  dbPath: config.dbPath,
  projectRoot: config.projectRoot,
  digestBudget: config.digestBudget,
  maxHits: config.maxHits,
  staleTtlMs: config.staleTtlMs,
  projectAliases: config.projectAliases,
});

try {
  const from = db.projectFor(fromArg);
  const to = toArg ? db.projectFor(toArg) : db.defaultProject;
  const count = Number(
    db.db.prepare('SELECT COUNT(*) AS n FROM memories WHERE project = ?').get(from.id)?.n,
  ) || 0;
  let updated = 0;
  if (apply && count && from.id !== to.id) {
    updated = db.db
      .prepare('UPDATE memories SET project = ?, project_label = ? WHERE project = ?')
      .run(to.id, to.label, from.id).changes;
  }
  const result = {
    from: from.id,
    to: to.id,
    rows: count,
    applied: updated,
    mode: apply ? 'apply' : 'dry-run',
  };
  if (asJson) console.log(JSON.stringify(result));
  else console.log(`${result.from} -> ${result.to}: ${count} linhas, ${updated} alteradas (${result.mode})`);
} catch (error) {
  console.error(`migrate-project: ${error?.message || error}`);
  process.exitCode = 1;
} finally {
  db.close();
}
