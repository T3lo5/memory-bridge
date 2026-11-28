import { config } from '../src/config.mjs';

const url = process.env.MEMORY_URL || 'http://memory-bridge:8787/mcp';
const token = config.token;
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

async function rpc(method, params = {}) {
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

async function tool(name, args = {}) {
  const response = await rpc('tools/call', { name, arguments: args });
  const result = response.body?.result;
  if (!result) throw new Error(`${name}: ${JSON.stringify(response.body)}`);
  return { ...result, text: result.content?.[0]?.text ?? '' };
}

async function main() {
  if (!token) throw new Error('MEMORY_TOKEN não está definido no ambiente');

  const health = await fetch(url.replace(/\/mcp$/, '/healthz')).then((r) => r.json());
  check('healthz', health.ok === true, JSON.stringify(health));
  check('FTS5 ativo', health.stats?.fts === true, JSON.stringify(health.stats));

  const tools = await rpc('tools/list');
  const names = (tools.body?.result?.tools || []).map((item) => item.name);
  check('4 tools disponíveis', names.length === 4 && names.includes('memory_context'), names.join(','));

  const resources = await rpc('resources/list');
  check('resource memory://context', (resources.body?.result?.resources || []).some((r) => r.uri === 'memory://context'));

  const prompts = await rpc('prompts/list');
  check('prompt remember', (prompts.body?.result?.prompts || []).some((p) => p.name === 'remember'));

  const key = `verify:bridge-${Date.now()}`;
  const saved = await tool('memory_save', {
    content: 'Verificação temporária do memory-bridge',
    key,
    type: 'fact',
    scope: 'global',
  });
  check('save no container', saved.text.includes('created'), saved.text);

  const found = await tool('memory_search', { query: 'Verificação temporária', scope: 'global', limit: 3 });
  check('search encontra o registro', found.text.includes(key), found.text);

  const digest = await tool('memory_context', { budget: 400 });
  check(
    'digest dentro do orçamento',
    Number(digest.structuredContent?.tokens) <= 400,
    JSON.stringify(digest.structuredContent),
  );

  const deleted = await tool('memory_delete', { key });
  check('delete limpa o registro de teste', deleted.text.includes('deleted'), deleted.text);

  const after = await tool('memory_search', { query: 'Verificação temporária', scope: 'global', limit: 3 });
  check('registro removido', !after.text.includes(key), after.text);

  console.log(`\n${pass} passaram, ${fail} falharam`);
  if (fail) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  fail++;
  console.error('ERRO:', error?.message || error);
  process.exitCode = 1;
}
