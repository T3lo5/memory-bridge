import { mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clampInt } from './util.mjs';

function csv(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

const port = clampInt(process.env.PORT, 1, 65535, 8787);
const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.env.HOME || '.', '.memory-bridge'));
mkdirSync(dataDir, { recursive: true });

const defaultOrigins = [
  `http://localhost:${port}`,
  `http://127.0.0.1:${port}`,
  `http://[::1]:${port}`,
];

function readExecToken() {
  if (process.env.MEMORY_EXEC_TOKEN) return process.env.MEMORY_EXEC_TOKEN.trim();
  const candidates = [
    process.env.EXEC_TOKEN_FILE,
    '/exec-config/exec-token',
    path.join(os.homedir(), '.config', 'memory-bridge', 'exec-token'),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      const value = readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch {
      // tenta o próximo
    }
  }
  return '';
}

export const config = Object.freeze({
  host: process.env.HOST || '127.0.0.1',
  port,
  dataDir,
  dbPath: path.join(dataDir, 'memory-bridge.db'),
  auditPath: path.join(dataDir, 'audit.jsonl'),
  projectRoot: path.resolve(process.env.PROJECT_ROOT || process.cwd()),
  token: process.env.MEMORY_TOKEN || '',
  allowedOrigins: new Set([...defaultOrigins, ...csv(process.env.ALLOWED_ORIGINS)]),
  digestBudget: clampInt(process.env.DIGEST_BUDGET, 80, 4000, 400),
  maxHits: clampInt(process.env.MAX_HITS, 1, 50, 10),
  staleTtlMs: clampInt(process.env.STALE_TTL_MS, 1000, 600000, 20000),
  maxBodyBytes: 1024 * 1024,
  projectAliases: csv(process.env.MEMORY_PROJECT_ALIASES).filter((value) => value.includes('=>')),
  execAgentUrl: process.env.EXEC_AGENT_URL || '',
  execToken: readExecToken(),
  version: '1.1.0',
});
