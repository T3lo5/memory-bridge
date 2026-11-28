import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseRoots, resolveAllowedPath, truncateOutput, validateCommand } from './exec-policy.mjs';

const CONFIG_DIR = process.env.EXEC_CONFIG_DIR || path.join(os.homedir(), '.config', 'memory-bridge');
const TOKEN_FILE = process.env.EXEC_TOKEN_FILE || path.join(CONFIG_DIR, 'exec-token');
const AUDIT_FILE = path.join(CONFIG_DIR, 'exec-audit.jsonl');
const HOST = process.env.EXEC_HOST || '127.0.0.1';
const PORT = Number.parseInt(process.env.EXEC_PORT || '8791', 10);
const ROOTS = parseRoots(process.env.EXEC_ROOTS);
const MAX_OUTPUT = Number.parseInt(process.env.EXEC_MAX_OUTPUT || '16000', 10);
const MAX_TIMEOUT = 30000;

mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });

function loadToken() {
  if (process.env.MEMORY_EXEC_TOKEN) return process.env.MEMORY_EXEC_TOKEN.trim();
  try {
    const existing = readFileSync(TOKEN_FILE, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // primeira execução
  }
  const generated = randomBytes(32).toString('hex');
  writeFileSync(TOKEN_FILE, `${generated}\n`, { mode: 0o600 });
  console.log(`[exec-agent] token criado em ${TOKEN_FILE}`);
  return generated;
}

const TOKEN = loadToken();

function authorized(req) {
  const header = String(req.headers.authorization || '');
  if (!header.startsWith('Bearer ')) return false;
  const provided = Buffer.from(header.slice(7), 'utf8');
  const expected = Buffer.from(TOKEN, 'utf8');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function ipAllowed(req) {
  if (HOST === '127.0.0.1' || HOST === '::1' || HOST === 'localhost') return true;
  const raw = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (raw === '127.0.0.1' || raw === '::1') return true;
  // Docker bridge padrão (host.docker.internal → 172.17.0.1); bloqueia LAN/internet.
  return /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(raw);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('body muito grande');
    chunks.push(chunk);
  }
  if (!chunks.length) return null;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function audit(entry) {
  try {
    appendFileSync(
      AUDIT_FILE,
      `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`,
    );
  } catch {
    // auditoria nunca derruba o agente
  }
}

function runCommand(input) {
  const { command, args } = validateCommand(input.command, input.args, ROOTS);
  const cwd = input.cwd ? resolveAllowedPath(input.cwd, ROOTS) : ROOTS[0];
  const timeoutMs = Math.min(
    MAX_TIMEOUT,
    Math.max(1000, Number.parseInt(input.timeoutMs || '10000', 10) || 10000),
  );

  return new Promise((resolve) => {
    const started = Date.now();
    const childEnv = { ...process.env };
    delete childEnv.MEMORY_EXEC_TOKEN;
    delete childEnv.EXEC_TOKEN_FILE;
    const child = spawn(command, args, {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      resolve({ ok: false, error: String(error?.message || error), exitCode: null, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      const output = truncateOutput(
        `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`,
        MAX_OUTPUT,
      );
      resolve({
        ok: code === 0,
        exitCode: code,
        output,
        durationMs: Date.now() - started,
      });
    });
  });
}

async function dispatch(input) {
  const op = String(input?.op || 'run');
  if (op === 'run') return runCommand(input);
  if (op === 'read') {
    const file = resolveAllowedPath(input.path, ROOTS);
    const text = readFileSync(file, 'utf8');
    return { ok: true, output: truncateOutput(text, MAX_OUTPUT), bytes: Buffer.byteLength(text) };
  }
  if (op === 'write') {
    const file = resolveAllowedPath(input.path, ROOTS, { write: true });
    const content = String(input.content ?? '');
    if (Buffer.byteLength(content) > 1024 * 1024) throw new Error('conteúdo muito grande');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    return { ok: true, bytes: Buffer.byteLength(content) };
  }
  if (op === 'list') {
    const dir = resolveAllowedPath(input.path || '.', ROOTS);
    const stats = statSync(dir);
    if (!stats.isDirectory()) throw new Error('não é diretório');
    const entries = readdirSync(dir, { withFileTypes: true })
      .map((entry) => `${entry.isDirectory() ? 'd' : '-'} ${entry.name}`)
      .slice(0, 300);
    return { ok: true, output: entries.join('\n') };
  }
  if (op === 'stat') {
    const file = resolveAllowedPath(input.path, ROOTS);
    const stats = statSync(file);
    return {
      ok: true,
      output: JSON.stringify({
        size: stats.size,
        isDirectory: stats.isDirectory(),
        mtimeMs: stats.mtimeMs,
      }),
    };
  }
  throw new Error(`op desconhecida: ${op}`);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, roots: ROOTS, version: '1.0.0' });
    }
    if (url.pathname !== '/exec') return sendJson(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' });
    if (!ipAllowed(req)) return sendJson(res, 403, { error: 'ip not allowed' });
    if (!authorized(req)) return sendJson(res, 401, { error: 'unauthorized' });

    const input = await readBody(req);
    if (!input) return sendJson(res, 400, { error: 'empty body' });

    const started = Date.now();
    try {
      const result = await dispatch(input);
      audit({
        op: input.op || 'run',
        command: input.command || null,
        args: Array.isArray(input.args) ? input.args.slice(0, 8) : [],
        path: input.path || null,
        ok: result.ok !== false,
        durationMs: Date.now() - started,
      });
      return sendJson(res, 200, result);
    } catch (error) {
      const message = String(error?.message || error);
      audit({ op: input.op || 'run', command: input.command || null, ok: false, error: message });
      return sendJson(res, 400, { ok: false, error: message });
    }
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: String(error?.message || error) });
  }
});

function shutdown(signal) {
  console.log(`[exec-agent] ${signal} recebido`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(PORT, HOST, () => {
  console.log(`[exec-agent] em http://${HOST}:${PORT}/exec`);
  console.log(`[exec-agent] roots: ${ROOTS.join(', ')}`);
  console.log(`[exec-agent] token: ${TOKEN_FILE}`);
});
