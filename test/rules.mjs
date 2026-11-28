import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MemoryDB } from '../src/db.mjs';

const script = path.resolve('scripts/install-rules.mjs');
const root = mkdtempSync(path.join(tmpdir(), 'memory-bridge-rules-'));
const dataDir = path.join(root, 'data');
mkdirSync(dataDir, { recursive: true });

let pass = 0;
let fail = 0;
function check(name, condition, detail = '') {
  if (condition) {
    pass += 1;
    console.log(`ok - ${name}`);
  } else {
    fail += 1;
    console.error(`FAIL - ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

function run(args) {
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || `exit ${result.status}`);
  return result.stdout.trim();
}

try {
  const file = path.join(root, 'AGENTS.md');
  writeFileSync(file, '# Projeto\n\nRegra local preservada.\n');

  const first = run([root]);
  check('snippet criado', first.startsWith('created '), first);
  const text = readFileSync(file, 'utf8');
  check('conteúdo local preservado', text.includes('# Projeto') && text.includes('Regra local preservada.'));
  check('marcadores únicos', text.split('<!-- memory-bridge:start -->').length === 2);
  check('regra de constraints no snippet', text.includes('memory://constraints'));

  const second = run([root]);
  check('segunda execução é idempotente', second.startsWith('unchanged '), second);

  run([root, '--dry-run', '--json']);
  check('dry-run não altera arquivo', readFileSync(file, 'utf8') === text);

  const custom = path.join(root, '.kilocode', 'rules', 'memory-bridge.md');
  check('alvo específico criado', run([root, '--file', custom]).startsWith('created '));

  const removed = run([root, '--remove']);
  const after = readFileSync(file, 'utf8');
  check('snippet removido', removed.startsWith('removed ') && !after.includes('memory-bridge:start'), removed);
  check('conteúdo local sobrevive ao remove', after.includes('Regra local preservada.'), after);

  const db = new MemoryDB({
    dbPath: path.join(dataDir, 'rules.db'),
    projectRoot: root,
    projectAliases: ['Z:/work=>/home/work'],
  });
  check('alias explícito wine/linux', db.projectFor('Z:/work/app').id === db.projectFor('/home/work/app').id);
  check('unidade Z: mapeada para raiz linux', db.projectFor('Z:\\home\\app').id === db.projectFor('/home/app').id);

  db.save({ content: 'Usar sempre pnpm', key: 'constraint:demo:package-manager', type: 'constraint', scope: 'global' });
  db.save({ content: 'Nota comum', key: 'note:demo', type: 'fact', scope: 'global' });
  const constraints = db.constraints({});
  check('resource de constraints filtra regras',
    constraints.text.includes('constraint:demo:package-manager') && !constraints.text.includes('note:demo'),
    constraints.text);

  const normalized = db.save({ content: 'Regra sem prefixo', key: 'sem-prefixo', type: 'constraint', scope: 'global' });
  check('constraint ganha prefixo no save', normalized.key.startsWith('constraint:'), normalized.key);
  const noteId = db.search({ query: 'Nota comum', limit: 5 }).hits[0]?.id;
  const rekeyed = db.update(noteId, { type: 'constraint' });
  check('constraint ganha prefixo no update', rekeyed.key.startsWith('constraint:'), rekeyed.key);

  for (let i = 0; i < 12; i += 1) {
    db.save({ content: `limite termo ${i}`, key: `limite:${i}`, type: 'fact', scope: 'global' });
  }
  const hits = db.search({ query: 'limite', limit: 20 }).hits;
  check('memory_search honra limit 20', hits.length === 12, String(hits.length));
  db.close();

  console.log(`\n${pass} passaram, ${fail} falharam`);
  if (fail) process.exitCode = 1;
} catch (error) {
  fail += 1;
  console.error('ERRO no teste de regras:', error);
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
