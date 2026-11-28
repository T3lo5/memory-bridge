import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { config } from './config.mjs';
import { MemoryDB } from './db.mjs';
import { uiHtml } from './ui.mjs';
import {
  PROMPTS,
  RESOURCES,
  SERVER_INSTRUCTIONS,
  TOOLS,
  callTool,
  getPrompt,
  readResource,
} from './tools.mjs';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const db = new MemoryDB({
  dbPath: config.dbPath,
  projectRoot: config.projectRoot,
  digestBudget: config.digestBudget,
  maxHits: config.maxHits,
  staleTtlMs: config.staleTtlMs,
  projectAliases: config.projectAliases,
});

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function sendHtml(res, body) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'",
  });
  res.end(body);
}

function authorized(req) {
  if (!config.token) return true;
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(config.token, 'utf8');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  const value = String(origin);
  if (config.allowedOrigins.has(value)) return true;
  try {
    const parsed = new URL(value);
    const loopback = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
    if (loopback.has(parsed.hostname)) return true;
    if (config.host !== '0.0.0.0' && parsed.hostname === config.host) return true;
  } catch {
    return false;
  }
  return false;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > config.maxBodyBytes) throw new HttpError(413, 'body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

function audit(message, status) {
  try {
    const entry = {
      ts: new Date().toISOString(),
      method: message?.method ?? null,
      tool: message?.params?.name ?? null,
      id: message?.id ?? null,
      status,
    };
    appendFileSync(config.auditPath, `${JSON.stringify(entry)}\n`);
  } catch {
    // Auditoria nunca pode derrubar o servidor.
  }
}

// A UI usa as mesmas funções do banco que as tools MCP — só muda o transporte.
async function handleApi(req, res, url) {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;
  // Status real no log: a resposta pode terminar em 400/401/404, não só 200.
  res.once('finish', () => {
    audit({ method: `${method} ${pathname}`, params: { name: 'api' }, id: null }, res.statusCode);
  });

  try {
    if (method === 'GET' && pathname === '/api/stats') {
      const stats = db.stats();
      const total = Object.values(stats.byScope).reduce((sum, count) => sum + count, 0);
      return sendJson(res, 200, {
        ...stats,
        version: config.version,
        total,
        projects: db.projects(),
        types: db.types(),
      });
    }

    if (method === 'GET' && pathname === '/api/digest') {
      return sendJson(res, 200, db.digest({ budget: url.searchParams.get('budget') }));
    }

    if (method === 'GET' && pathname === '/api/export') {
      return sendJson(res, 200, {
        version: config.version,
        exportedAt: new Date().toISOString(),
        memories: db.exportAll(),
      });
    }

    if (method === 'POST' && pathname === '/api/import') {
      const body = await readBody(req);
      const records = body?.memories ?? body?.items;
      if (!Array.isArray(records)) throw new HttpError(400, 'memories deve ser um array');
      return sendJson(res, 200, db.importRecords(records, 'ui-import'));
    }

    if (pathname === '/api/memories') {
      if (method === 'GET') {
        return sendJson(res, 200, db.list({
          limit: url.searchParams.get('limit'),
          offset: url.searchParams.get('offset'),
          q: url.searchParams.get('q'),
          scope: url.searchParams.get('scope') || 'all',
          type: url.searchParams.get('type') || '',
          project: url.searchParams.get('project') || '',
        }));
      }
      if (method === 'POST') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpError(400, 'body inválido');
        }
        const result = db.save({
          content: body.content,
          key: body.key,
          type: body.type,
          scope: body.scope || 'project',
          project: body.project,
          files: Array.isArray(body.files) ? body.files : [],
          source: 'ui',
        });
        return sendJson(res, 200, result);
      }
    }

    const match = pathname.match(/^\/api\/memories\/(\d+)(?:\/([a-z]+))?$/);
    if (match) {
      const id = Number(match[1]);
      const action = match[2] || '';

      if (method === 'GET' && !action) {
        const item = db.get(id);
        return item ? sendJson(res, 200, item) : sendJson(res, 404, { error: 'não encontrado' });
      }
      if (method === 'POST' && action === 'verify') {
        return sendJson(res, 200, db.save({ id }));
      }
      if ((method === 'PATCH' || method === 'PUT') && !action) {
        const body = await readBody(req);
        const patch = {};
        for (const field of ['content', 'key', 'type', 'scope', 'project', 'files', 'pins', 'stale']) {
          if (body && Object.prototype.hasOwnProperty.call(body, field)) patch[field] = body[field];
        }
        return sendJson(res, 200, db.update(id, patch));
      }
      if (method === 'DELETE' && !action) {
        const result = db.remove({ ids: [id] });
        return result.deleted.length
          ? sendJson(res, 200, result)
          : sendJson(res, 404, { error: 'não encontrado' });
      }
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (error) {
    if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
    return sendJson(res, 400, { error: String(error?.message || error) });
  }
}

// structuredContent do MCP precisa ser sempre um objeto (record). Listas viram { items: [...] }.
function toStructured(value) {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return { items: value };
  if (value !== null && typeof value === 'object') return value;
  return { value };
}

function dispatch(message) {
  const request = message ?? {};
  const { id, method, params } = request;
  const notification = id === undefined;

  if (request.jsonrpc !== '2.0' || typeof method !== 'string') {
    return { response: { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request' } } };
  }
  if (method.startsWith('notifications/')) return { notification: true };

  try {
    let result;
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'memory-bridge', version: config.version },
          instructions: SERVER_INSTRUCTIONS,
        };
        break;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: TOOLS };
        break;
      case 'tools/call': {
        const name = params?.name;
        if (typeof name !== 'string') throw new Error('params.name é obrigatório');
        try {
          const output = callTool(db, name, params?.arguments ?? {});
          const structured = toStructured(output.structured);
          result = {
            content: [{ type: 'text', text: output.text }],
            ...(structured !== undefined ? { structuredContent: structured } : {}),
            isError: false,
          };
        } catch (error) {
          result = {
            content: [{ type: 'text', text: String(error?.message || error) }],
            isError: true,
          };
        }
        break;
      }
      case 'resources/list':
        result = { resources: RESOURCES };
        break;
      case 'resources/read': {
        const uri = params?.uri;
        if (typeof uri !== 'string') throw new Error('params.uri é obrigatório');
        result = {
          contents: [{ uri, mimeType: 'text/plain', text: readResource(db, uri) }],
        };
        break;
      }
      case 'prompts/list':
        result = { prompts: PROMPTS };
        break;
      case 'prompts/get': {
        if (typeof params?.name !== 'string') throw new Error('params.name é obrigatório');
        result = getPrompt(db, params.name, params?.arguments ?? {});
        break;
      }
      default:
        return {
          response: {
            jsonrpc: '2.0',
            id: id ?? null,
            error: { code: -32601, message: `Method not found: ${method}` },
          },
        };
    }
    return { response: { jsonrpc: '2.0', id: id ?? null, result } };
  } catch (error) {
    return {
      response: {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code: -32603, message: String(error?.message || error) },
      },
    };
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, version: config.version, stats: db.stats() });
    }
    // A página é estática e não contém segredo: o token é pedido nela e trafega
    // somente no Authorization das chamadas /api/*.
    if (req.method === 'GET' && ['/', '/ui', '/ui/', '/ui.html'].includes(url.pathname)) {
      return sendHtml(res, uiHtml);
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (url.pathname.startsWith('/api/')) {
      if (!authorized(req)) {
        audit({ method: 'api', params: { name: url.pathname }, id: null }, 401);
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      if (!originAllowed(req)) {
        audit({ method: 'api', params: { name: url.pathname }, id: null }, 403);
        return sendJson(res, 403, { error: 'forbidden origin' });
      }
      return handleApi(req, res, url);
    }
    if (url.pathname === '/exec') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
      if (!authorized(req)) {
        audit({ method: 'exec', params: { name: 'unauthorized' }, id: null }, 401);
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      if (!originAllowed(req)) {
        audit({ method: 'exec', params: { name: 'forbidden origin' }, id: null }, 403);
        return sendJson(res, 403, { error: 'forbidden origin' });
      }
      if (!config.execAgentUrl || !config.execToken) {
        return sendJson(res, 503, {
          ok: false,
          error: 'exec indisponível: configure EXEC_AGENT_URL e o token do agente no host',
        });
      }
      const body = await readBody(req);
      if (!body) return sendJson(res, 400, { error: 'empty body' });
      let upstream;
      try {
        upstream = await fetch(config.execAgentUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.execToken}`,
          },
          body: JSON.stringify(body),
        });
      } catch (error) {
        return sendJson(res, 502, {
          ok: false,
          error: `agente /exec indisponível em ${config.execAgentUrl}: ${String(error?.message || error)}`,
        });
      }
      const text = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(text);
    }
    if (url.pathname !== '/mcp') return sendJson(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    if (!authorized(req)) {
      audit({ method: 'mcp', params: { name: 'unauthorized' }, id: null }, 401);
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    if (!originAllowed(req)) {
      audit({ method: 'mcp', params: { name: 'forbidden origin' }, id: null }, 403);
      return sendJson(res, 403, { error: 'forbidden origin' });
    }

    const body = await readBody(req);
    if (!body) return sendJson(res, 400, { error: 'empty body' });

    if (Array.isArray(body)) {
      const outcomes = body.map((message) => dispatch(message));
      if (outcomes.every((outcome) => outcome.notification)) {
        res.writeHead(202);
        return res.end();
      }
      for (const message of body) audit(message, 200);
      return sendJson(res, 200, outcomes.filter((outcome) => outcome.response).map((outcome) => outcome.response));
    }

    audit(body, 200);
    const outcome = dispatch(body);
    if (outcome.notification) {
      res.writeHead(202);
      return res.end();
    }
    return sendJson(res, 200, outcome.response);
  } catch (error) {
    if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
    console.error('[memory-bridge] erro interno:', error);
    return sendJson(res, 500, { error: 'internal error' });
  }
});

function shutdown(signal) {
  console.log(`[memory-bridge] ${signal} recebido, fechando...`);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(config.port, config.host, () => {
  console.log(
    `[memory-bridge] v${config.version} em http://${config.host}:${config.port}/mcp ` +
      `(ui=http://${config.host}:${config.port}/, db=${config.dbPath}, ` +
      `projeto=${db.defaultProject.id}, fts5=${db.fts})`,
  );
  if (!config.token) {
    console.warn('[memory-bridge] AVISO: MEMORY_TOKEN vazio. Aceitando sem autenticação; use somente em loopback.');
  }
});
