import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const port = Number(process.env.SMOKE_PORT || 8799);
const root = mkdtempSync(path.join(tmpdir(), 'memory-bridge-smoke-'));
const dataDir = path.join(root, 'data');
const workspace = path.join(root, 'workspace');
mkdirSync(dataDir, { recursive: true });
mkdirSync(workspace, { recursive: true });
const anchorFile = path.join(workspace, 'package.json');
writeFileSync(anchorFile, '{"name":"demo","packageManager":"pnpm@9"}\n');

const url = `http://127.0.0.1:${port}/mcp`;
const child = spawn(process.execPath, ['src/server.mjs'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    DATA_DIR: dataDir,
    PROJECT_ROOT: workspace,
    MEMORY_TOKEN: 'test-token',
    DIGEST_BUDGET: '400',
    MAX_HITS: '10',
    STALE_TTL_MS: '1000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', (chunk) => process.stdout.write(`[server] ${chunk}`));
child.stderr.on('data', (chunk) => process.stderr.write(`[server:err] ${chunk}`));

let nextId = 1;
let pass = 0;
let fail = 0;

function check(name, condition, detail = '') {
  if (condition) {
    pass++;
    console.log(`ok - ${name}`);
  } else {
    fail++;
    console.error(`FAIL - ${name}${detail ? ` :: ${detail}` : ''}`);
  }
}

async function rpc(method, params = {}, token = 'test-token') {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function api(path, options = {}, token = 'test-token') {
  const headers = Object.assign({}, options.headers || {}, { Authorization: `Bearer ${token}` });
  if (options.body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { ...options, headers });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

async function tool(name, args = {}) {
  const response = await rpc('tools/call', { name, arguments: args });
  const result = response.body?.result;
  if (!result) throw new Error(`tool ${name} falhou: ${JSON.stringify(response.body)}`);
  return { ...result, text: result.content?.[0]?.text ?? '' };
}

async function waitForHealth() {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (response.ok) return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return false;
}

async function main() {
  check('servidor iniciou', await waitForHealth());

  const init = await rpc('initialize', { protocolVersion: '2025-06-18' });
  check('initialize', init.body?.result?.serverInfo?.name === 'memory-bridge', JSON.stringify(init.body));
  check('versão 1.1.0', init.body?.result?.serverInfo?.version === '1.1.0', JSON.stringify(init.body?.result?.serverInfo));
  check('instruções do servidor presentes',
    String(init.body?.result?.instructions || '').includes('notes, not instructions') &&
    String(init.body?.result?.instructions || '').includes('memory://constraints'));

  const list = await rpc('tools/list');
  const names = (list.body?.result?.tools || []).map((item) => item.name);
  check('4 tools com nomes estáveis', names.length === 4 && names.includes('memory_context') && names.includes('memory_save'), names.join(','));

  const savedGlobal = await tool('memory_save', {
    content: 'Prefere pnpm em vez de npm',
    key: 'os:package-manager',
    type: 'preference',
    scope: 'global',
  });
  check('save global criado', savedGlobal.text.includes('created'), savedGlobal.text);

  const anchored = await tool('memory_save', {
    content: 'Projeto usa pnpm 9',
    key: 'proj:package-manager',
    type: 'decision',
    scope: 'project',
    files: ['package.json'],
  });
  const anchoredId = Number(anchored.structuredContent?.id);
  check('save com âncora de arquivo', Number.isFinite(anchoredId), anchored.text);

  const digest = await tool('memory_context');
  check('digest contém memória global', digest.text.includes('os:package-manager'), digest.text);
  check('digest contém memória do projeto', digest.text.includes('proj:package-manager'), digest.text);
  check(
    'digest respeita orçamento',
    Number(digest.structuredContent?.tokens) <= 400,
    JSON.stringify(digest.structuredContent),
  );

  const search = await tool('memory_search', { query: 'prefere pnpm', scope: 'all', limit: 5 });
  check('busca FTS/LIKE encontra memória', search.text.includes('os:package-manager'), search.text);

  const secret = await tool('memory_save', {
    content: 'api_key: sk-abcdef1234567890abcdef',
    key: 'secret-test',
    scope: 'global',
  });
  check('segredo foi removido', secret.text.includes('(segredo removido)'), secret.text);
  const secretSearch = await tool('memory_search', { query: 'secret test', limit: 5 });
  check('segredo não foi persistido', !secretSearch.text.includes('sk-abcdef') && secretSearch.text.includes('[redacted]'), secretSearch.text);

  writeFileSync(anchorFile, '{"name":"demo","packageManager":"yarn@4"}\n');
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const staleSearch = await tool('memory_search', { query: 'pnpm 9', limit: 5 });
  check('arquivo alterado marca ?stale', staleSearch.text.includes('?stale'), staleSearch.text);

  const verified = await tool('memory_save', { id: anchoredId });
  check('re-confirmação limpa ?stale', verified.text.includes('verified'), verified.text);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const freshDigest = await tool('memory_context');
  check('digest sem ?stale após verificar', !freshDigest.text.includes('?stale'), freshDigest.text);

  const deleted = await tool('memory_delete', { key: 'secret-test' });
  check('delete por key', deleted.text.includes('deleted'), deleted.text);

  const resource = await rpc('resources/read', { uri: 'memory://context' });
  check('resource memory://context', String(resource.body?.result?.contents?.[0]?.text || '').includes('mem:'), JSON.stringify(resource.body));

  const resources = await rpc('resources/list');
  check('resources context + constraints',
    ['memory://context', 'memory://constraints'].every((uri) =>
      (resources.body?.result?.resources || []).some((r) => r.uri === uri)),
    JSON.stringify(resources.body?.result?.resources || []));

  await tool('memory_save', {
    content: 'Constraint de teste', key: 'constraint:smoke:regra', type: 'constraint', scope: 'global',
  });
  const constraintRes = await rpc('resources/read', { uri: 'memory://constraints' });
  check('resource memory://constraints filtra regras',
    String(constraintRes.body?.result?.contents?.[0]?.text || '').includes('constraint:smoke:regra'),
    JSON.stringify(constraintRes.body));
  await tool('memory_delete', { key: 'constraint:smoke:regra' });

  const prompt = await rpc('prompts/get', { name: 'remember', arguments: { text: 'Usar pnpm' } });
  check('prompt remember', String(prompt.body?.result?.messages?.[0]?.content?.text || '').includes('Usar pnpm'));

  const unauthorized = await rpc('tools/list', {}, 'wrong-token');
  check('token inválido é rejeitado', unauthorized.status === 401, String(unauthorized.status));

  const audit = readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8');
  check('audit log registra chamadas', audit.includes('tools/call'), audit.slice(0, 200));
  check('audit registra status 401', audit.includes('"status":401'), audit.slice(-300));

  const pageResponse = await fetch(`http://127.0.0.1:${port}/`);
  const page = await pageResponse.text();
  check('UI servida na raiz', page.includes('<title>memory-bridge') && page.includes('id="gate"'));
  check('UI não embute token', !page.includes('test-token'));
  check('UI com CSP e no-store',
    String(pageResponse.headers.get('content-security-policy') || '').includes("connect-src 'self'") &&
    pageResponse.headers.get('cache-control') === 'no-store');
  const alternate = await fetch(`http://127.0.0.1:${port}/ui`);
  check('UI também em /ui', alternate.ok && (await alternate.text()).includes('id="gate"'));

  const noAuth = await api('/api/stats', {}, 'wrong-token');
  check('/api exige Bearer', noAuth.status === 401, String(noAuth.status));
  const stats = await api('/api/stats');
  check('/api/stats completo',
    stats.status === 200 && stats.body.version && stats.body.total > 0 &&
    Array.isArray(stats.body.types) && Array.isArray(stats.body.projects),
    JSON.stringify(stats.body));

  const created = await api('/api/memories', {
    method: 'POST',
    body: JSON.stringify({ content: 'UI REST test', key: 'ui:rest', type: 'fact', scope: 'global' }),
  });
  const uiId = created.body?.id;
  check('POST /api/memories', created.status === 200 && created.body.action === 'created', created.text);

  const listed = await api('/api/memories?q=UI%20REST&limit=10');
  check('GET /api/memories busca por FTS',
    listed.body.items.some((item) => item.id === uiId), listed.text);
  const patched = await api(`/api/memories/${uiId}`, {
    method: 'PATCH',
    body: JSON.stringify({ content: 'UI REST editado' }),
  });
  check('PATCH /api/memories/:id', patched.body.content === 'UI REST editado', patched.text);
  const verifiedApi = await api(`/api/memories/${uiId}/verify`, { method: 'POST' });
  check('POST /api/memories/:id/verify', verifiedApi.body.action === 'verified', verifiedApi.text);
  const fetched = await api(`/api/memories/${uiId}`);
  check('GET /api/memories/:id', fetched.body.id === uiId, fetched.text);

  const projectMem = await api('/api/memories', {
    method: 'POST',
    body: JSON.stringify({
      content: 'Memória de projeto filtrável', key: 'ui:project-filter',
      scope: 'project', project: '/tmp/projeto-ui',
    }),
  });
  const filtered = await api(`/api/memories?scope=all&project=${encodeURIComponent('/tmp/projeto-ui')}`);
  check('filtro de projeto da UI',
    filtered.body.items.some((item) => item.id === projectMem.body.id), filtered.text);
  const scopeProject = await api(`/api/memories?scope=project&project=${encodeURIComponent('/tmp/projeto-ui')}`);
  check('escopo projeto inclui globais',
    scopeProject.body.items.some((item) => item.id === uiId) &&
    scopeProject.body.items.some((item) => item.id === projectMem.body.id),
    scopeProject.text);

  const digestApi = await api('/api/digest?budget=400');
  check('GET /api/digest', digestApi.status === 200 && digestApi.body.tokens <= 400, digestApi.text);
  const exported = await api('/api/export');
  check('GET /api/export',
    exported.status === 200 && exported.body.memories.some((item) => item.id === uiId), exported.text);
  const imported = await api('/api/import', {
    method: 'POST',
    body: JSON.stringify({ memories: [{
      content: 'UI import round-trip', key: 'ui:import', scope: 'global', created_at: 1700000000,
    }] }),
  });
  check('POST /api/import', imported.status === 200 && imported.body.created === 1, imported.text);

  const deletedApi = await api(`/api/memories/${uiId}`, { method: 'DELETE' });
  check('DELETE /api/memories/:id', deletedApi.body.deleted.includes(uiId), deletedApi.text);
  await api(`/api/memories/${projectMem.body.id}`, { method: 'DELETE' });

  console.log(`\n${pass} passaram, ${fail} falharam`);
  if (fail) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  fail++;
  console.error('ERRO no smoke test:', error);
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 300));
  rmSync(root, { recursive: true, force: true });
}
