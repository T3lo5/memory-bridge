import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  clampInt,
  estimateTokens,
  ftsExpression,
  hashText,
  normalizeKey,
  nowSec,
  redactSecrets,
  safeRelativePath,
  splitTerms,
  truncate,
} from './util.mjs';

const SCOPES = new Set(['global', 'project', 'session', 'agent']);
const CONSTRAINT_PREFIX = /^constraint[: /]/i;

/** Regras precisam de endereço previsível para aparecer em memory://constraints. */
function normalizedKey(type, key) {
  const value = normalizeKey(key);
  if (normalizeKey(type).toLowerCase() === 'constraint' && !CONSTRAINT_PREFIX.test(value)) {
    return normalizeKey(`constraint:${value}`);
  }
  return value;
}

export class MemoryDB {
  constructor({ dbPath, projectRoot, digestBudget = 400, maxHits = 10, staleTtlMs = 20000, projectAliases = [] }) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.projectRoot = path.resolve(projectRoot || process.cwd());
    this.digestBudget = digestBudget;
    this.maxHits = maxHits;
    this.staleTtlMs = staleTtlMs;
    this.projectAliases = Array.isArray(projectAliases) ? projectAliases : [];
    this.ftsError = '';
    this.lastStaleCheck = 0;
    this.defaultProject = this._makeProject(
      process.env.MEMORY_PROJECT || process.env.MEMORY7_PROJECT || this.projectRoot,
    );
    this.fts = this._init();
  }

  _init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'fact',
        scope TEXT NOT NULL DEFAULT 'project',
        project TEXT NOT NULL DEFAULT '',
        project_label TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'agent',
        files TEXT NOT NULL DEFAULT '[]',
        file_hash TEXT NOT NULL DEFAULT '',
        pins INTEGER NOT NULL DEFAULT 0,
        uses INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_used_at INTEGER,
        deleted_at INTEGER,
        stale INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_key
        ON memories(scope, project, key) WHERE deleted_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_mem_project ON memories(project, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_mem_scope ON memories(scope, deleted_at);
      CREATE INDEX IF NOT EXISTS idx_mem_updated ON memories(updated_at DESC);
    `);

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          content, key, type, scope,
          content='memories', content_rowid='id',
          tokenize='porter unicode61'
        );
        CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memories_fts(rowid, content, key, type, scope)
          VALUES (new.id, new.content, new.key, new.type, new.scope);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content, key, type, scope)
          VALUES ('delete', old.id, old.content, old.key, old.type, old.scope);
        END;
        CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
          INSERT INTO memories_fts(memories_fts, rowid, content, key, type, scope)
          VALUES ('delete', old.id, old.content, old.key, old.type, old.scope);
          INSERT INTO memories_fts(rowid, content, key, type, scope)
          VALUES (new.id, new.content, new.key, new.type, new.scope);
        END;
      `);
      this.db.prepare('SELECT rowid FROM memories_fts LIMIT 1').all();
      return true;
    } catch (error) {
      this.ftsError = String(error?.message || error);
      try {
        this.db.exec(`
          DROP TRIGGER IF EXISTS memories_ai;
          DROP TRIGGER IF EXISTS memories_au;
          DROP TRIGGER IF EXISTS memories_ad;
          DROP TABLE IF EXISTS memories_fts;
        `);
      } catch {
        // FTS indisponível: o fallback LIKE continua funcional.
      }
      return false;
    }
  }

  _makeProject(value) {
    let cleaned = String(value ?? '').trim();
    for (const alias of this.projectAliases) {
      const [from, to = ''] = String(alias).split('=>', 2).map((part) => part.trim());
      if (from && cleaned.toLowerCase().startsWith(from.toLowerCase())) {
        cleaned = to + cleaned.slice(from.length);
        break;
      }
    }
    // Wine monta o filesystem Linux em Z:; sem isso o mesmo projeto vira
    // dois ids diferentes conforme o harness que chama.
    if (/^z:/i.test(cleaned)) cleaned = cleaned.slice(2);
    if (!cleaned || cleaned === '/' || cleaned === '\\') {
      return { id: 'default', label: '' };
    }
    if (/^(?:sha256:)?[0-9a-f]{12,64}$/i.test(cleaned)) {
      return { id: cleaned.replace(/^sha256:/i, '').slice(0, 16), label: '' };
    }
    const normalized = cleaned.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return { id: hashText(normalized).slice(0, 16), label: truncate(cleaned, 120) };
  }

  projectFor(value) {
    return value ? this._makeProject(value) : this.defaultProject;
  }

  _hashFiles(files) {
    if (!files.length) return '';
    const parts = files.map((relative) => {
      const absolute = path.join(this.projectRoot, relative);
      try {
        return existsSync(absolute) ? hashText(readFileSync(absolute)) : '';
      } catch {
        return '';
      }
    });
    return hashText(parts.join('\u0000'));
  }

  _checkStale() {
    if (Date.now() - this.lastStaleCheck < this.staleTtlMs) return;
    this.lastStaleCheck = Date.now();
    const rows = this.db
      .prepare("SELECT id, files, file_hash FROM memories WHERE deleted_at IS NULL AND files <> '[]' LIMIT 500")
      .all();
    const update = this.db.prepare('UPDATE memories SET stale = ? WHERE id = ?');
    for (const row of rows) {
      let files = [];
      try {
        files = JSON.parse(row.files || '[]');
      } catch {
        continue;
      }
      if (!files.length) continue;
      const missing = files.some((relative) => !existsSync(path.join(this.projectRoot, relative)));
      const hash = this._hashFiles(files);
      const next = missing ? 2 : hash && hash !== row.file_hash ? 1 : 0;
      if (next !== row.stale) update.run(next, row.id);
    }
  }

  save(input = {}) {
    const scope = String(input.scope || 'project').toLowerCase();
    if (!SCOPES.has(scope)) {
      throw new Error(`scope inválido: ${scope} (use global, project, session ou agent)`);
    }
    const type = normalizeKey(input.type || 'fact').slice(0, 40) || 'fact';
    const project = this.projectFor(input.project);
    const now = nowSec();

    if (input.id != null && !input.content) {
      const id = Number.parseInt(input.id, 10);
      if (!Number.isFinite(id)) throw new Error('id inválido');
      const row = this.db.prepare('SELECT * FROM memories WHERE id = ? AND deleted_at IS NULL').get(id);
      if (!row) throw new Error(`memória #${id} não encontrada`);
      let files = [];
      try {
        files = JSON.parse(row.files || '[]');
      } catch {
        files = [];
      }
      const hash = this._hashFiles(files);
      const stale = hash && files.length ? 0 : row.stale;
      this.db
        .prepare('UPDATE memories SET stale = ?, file_hash = ?, updated_at = ? WHERE id = ?')
        .run(stale, hash || row.file_hash, now, id);
      return { id, action: 'verified', key: row.key, stale };
    }

    const original = String(input.content ?? '');
    if (!original.trim()) throw new Error('content não pode ser vazio');
    if (original.length > 8000) throw new Error('content muito longo (máx. 8000 caracteres)');
    const redacted = redactSecrets(original);
    const content = redacted.text || '[redacted]';
    const key = normalizedKey(type, input.key || `auto:${hashText(content).slice(0, 16)}`).slice(0, 160);
    const files = (Array.isArray(input.files) ? input.files : [])
      .map(safeRelativePath)
      .filter(Boolean)
      .slice(0, 20);
    const fileHash = this._hashFiles(files);
    const projectId = scope === 'global' ? '' : project.id;
    const projectLabel = scope === 'global' ? '' : project.label;

    const existing = this.db
      .prepare('SELECT * FROM memories WHERE scope = ? AND project = ? AND key = ? AND deleted_at IS NULL')
      .get(scope, projectId, key);

    if (existing) {
      if (input.replace === false || existing.content === content) {
        return {
          id: Number(existing.id),
          action: existing.content === content ? 'unchanged' : 'kept',
          key,
          redacted: redacted.redacted,
        };
      }
      this.db
        .prepare(
          `UPDATE memories SET content = ?, type = ?, files = ?, file_hash = ?, stale = ?,
           updated_at = ?, source = ? WHERE id = ?`,
        )
        .run(
          content,
          type,
          JSON.stringify(files),
          fileHash,
          0,
          now,
          String(input.source || 'agent'),
          existing.id,
        );
      return { id: Number(existing.id), action: 'updated', key, redacted: redacted.redacted };
    }

    const info = this.db
      .prepare(
        `INSERT INTO memories
         (key, content, type, scope, project, project_label, source, files, file_hash,
          pins, uses, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      )
      .run(
        key,
        content,
        type,
        scope,
        projectId,
        projectLabel,
        String(input.source || 'agent'),
        JSON.stringify(files),
        fileHash,
        now,
        now,
      );
    return { id: Number(info.lastInsertRowid), action: 'created', key, redacted: redacted.redacted };
  }

  _getRows(ids) {
    if (!ids.length) return [];
    const placeholders = ids.map(() => '?').join(', ');
    return this.db
      .prepare(`SELECT * FROM memories WHERE deleted_at IS NULL AND id IN (${placeholders})`)
      .all(...ids);
  }

  _scopeMatch(row, scope, project) {
    if (scope === 'all' || scope === 'any-project') return true;
    if (scope === 'global') return row.scope === 'global';
    if (scope === 'project') return row.project === project.id || row.scope === 'global';
    return row.scope === scope;
  }

  _score(row, project, base = 0.2) {
    const ageDays = Math.max(0, (nowSec() - Number(row.updated_at || 0)) / 86400);
    const recency = Math.max(0.15, Math.exp(-ageDays / 60));
    const uses = Math.min(Number(row.uses) || 0, 20) * 0.02;
    const pins = Math.min(Number(row.pins) || 0, 5) * 0.08;
    const projectBoost = row.scope === 'global' || row.project === project.id ? 0.2 : 0;
    const stalePenalty = row.stale ? 0.15 : 0;
    return base + recency * 0.25 + uses + pins + projectBoost - stalePenalty;
  }

  _line(row) {
    const flag = row.stale === 2 ? ' ?missing' : row.stale === 1 ? ' ?stale' : '';
    const text = String(row.content).replace(/\s+/g, ' ');
    return `#${row.id} [${row.scope}/${row.type}${flag}] ${row.key || '-'}: ${truncate(text, 180)}`;
  }

  search(input = {}) {
    this._checkStale();
    const query = String(input.query ?? '').trim();
    if (!splitTerms(query).length) return { hits: [], lines: [] };

    const limit = clampInt(input.limit, 1, 50, Math.min(5, this.maxHits));
    const scope = String(input.scope || 'all');
    const project = this.projectFor(input.project);
    let candidates = [];

    if (this.fts) {
      for (const mode of ['and', 'or']) {
        const expression = ftsExpression(query, mode);
        if (!expression) continue;
        try {
          candidates = this.db
            .prepare(
              `SELECT rowid AS id, bm25(memories_fts, 4.0, 2.0, 1.0, 0.5) AS rank
               FROM memories_fts WHERE memories_fts MATCH ? ORDER BY rank LIMIT 60`,
            )
            .all(expression);
        } catch {
          candidates = [];
        }
        if (candidates.length) break;
      }
    }

    let rows;
    if (candidates.length) {
      const rankById = new Map(candidates.map((item) => [Number(item.id), Number(item.rank) || 0]));
      rows = this._getRows(candidates.map((item) => Number(item.id))).map((row) => ({
        ...row,
        base: Math.max(0, -rankById.get(Number(row.id))),
      }));
    } else {
      const terms = splitTerms(query);
      const conditions = terms.map(() => '(content LIKE ? OR key LIKE ?)').join(' OR ');
      const params = terms.flatMap((term) => [`%${term}%`, `%${term}%`]);
      rows = this.db
        .prepare(
          `SELECT *, 0.2 AS base FROM memories WHERE deleted_at IS NULL AND (${conditions})
           ORDER BY updated_at DESC LIMIT 80`,
        )
        .all(...params);
    }

    const ranked = rows
      .filter((row) => this._scopeMatch(row, scope, project))
      .map((row) => ({ row, score: this._score(row, project, row.base ?? 0.2) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    if (ranked.length) {
      const touch = this.db.prepare('UPDATE memories SET uses = uses + 1, last_used_at = ? WHERE id = ?');
      for (const { row } of ranked) touch.run(nowSec(), row.id);
    }

    return {
      hits: ranked.map(({ row }) => ({
        id: Number(row.id),
        key: row.key,
        scope: row.scope,
        type: row.type,
        stale: row.stale,
        text: row.content,
      })),
      lines: ranked.map(({ row }) => this._line(row)),
    };
  }

  digest(input = {}) {
    this._checkStale();
    const project = this.projectFor(input.project);
    const budget = clampInt(input.budget, 80, 4000, this.digestBudget);
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE deleted_at IS NULL
         AND (scope = 'global' OR scope = 'session' OR project = ?)
         ORDER BY updated_at DESC LIMIT 300`,
      )
      .all(project.id);

    const ranked = rows
      .map((row) => ({ row, score: this._score(row, project, 0.15) }))
      .sort((a, b) => b.score - a.score);
    const staleIds = rows.filter((row) => row.stale).map((row) => Number(row.id));
    const header = `mem: ${rows.filter((row) => row.scope === 'global').length} global, ${
      rows.filter((row) => row.project === project.id).length
    } project; stale: ${staleIds.length ? staleIds.slice(0, 12).join(',') : 'none'}`;

    const lines = [header];
    let used = estimateTokens(header);
    for (const { row } of ranked) {
      const line = this._line(row);
      const cost = estimateTokens(line);
      if (used + cost > budget) continue;
      lines.push(line);
      used += cost;
      if (lines.length >= 60) break;
    }
    return { text: lines.join('\n'), tokens: used, total: rows.length, staleIds };
  }

  /** Regras que devem sobreviver a troca de harness: globais + projeto atual. */
  constraints(input = {}) {
    this._checkStale();
    const project = this.projectFor(input.project);
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE deleted_at IS NULL
         AND (scope = 'global' OR project = ?)
         AND (type = 'constraint' OR key LIKE 'constraint:%' OR key LIKE 'constraint/%')
         ORDER BY updated_at DESC LIMIT 200`,
      )
      .all(project.id);
    const ranked = rows
      .map((row) => ({ row, score: this._score(row, project, 0.2) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 100);
    const header = `constraints: ${ranked.length} (global + projeto ${project.id})`;
    return {
      text: [header, ...ranked.map(({ row }) => this._line(row))].join('\n'),
      items: ranked.map(({ row }) => this._row(row)),
      total: rows.length,
    };
  }

  remove(input = {}) {
    const ids = [];
    const rawIds = Array.isArray(input.ids) ? input.ids : input.ids != null ? [input.ids] : [];
    for (const value of rawIds) {
      const id = Number.parseInt(value, 10);
      if (Number.isFinite(id)) ids.push(id);
    }
    const key = normalizeKey(input.key || '');
    const query = String(input.query || '').trim();
    if (!ids.length && !key && !query) throw new Error('informe ids, key ou query');

    if (key) {
      const rows = this.db
        .prepare('SELECT id, key FROM memories WHERE deleted_at IS NULL AND key = ?')
        .all(key);
      if (rows.length === 1) ids.push(Number(rows[0].id));
      else if (rows.length > 1) {
        return {
          deleted: [],
          candidates: rows.map((row) => ({ id: Number(row.id), key: row.key })),
          error: 'key ambígua',
        };
      }
    }

    if (query) {
      const found = this.search({ query, limit: this.maxHits });
      if (found.hits.length === 1) ids.push(found.hits[0].id);
      else {
        return {
          deleted: [],
          candidates: found.hits.map((hit) => ({ id: hit.id, key: hit.key })),
          error: found.hits.length ? 'query ambígua' : 'nenhuma memória encontrada',
        };
      }
    }

    const unique = [...new Set(ids)].slice(0, 50);
    const statement = this.db.prepare(
      'UPDATE memories SET deleted_at = ?, stale = 0 WHERE id = ? AND deleted_at IS NULL',
    );
    const now = nowSec();
    const deleted = [];
    for (const id of unique) {
      const info = statement.run(now, id);
      if (info.changes) deleted.push(id);
    }
    return { deleted };
  }

  /** Serializa uma linha crua para o formato consumido pela UI/API REST. */
  _row(row) {
    let files = [];
    try {
      files = JSON.parse(row.files || '[]');
    } catch {
      files = [];
    }
    return {
      id: Number(row.id),
      key: row.key,
      content: row.content,
      type: row.type,
      scope: row.scope,
      project: row.project,
      projectLabel: row.project_label,
      source: row.source,
      files,
      pins: Number(row.pins) || 0,
      uses: Number(row.uses) || 0,
      stale: Number(row.stale) || 0,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      lastUsedAt: row.last_used_at == null ? null : Number(row.last_used_at),
      deletedAt: row.deleted_at == null ? null : Number(row.deleted_at),
    };
  }

  /** Ids candidatos para uma consulta livre (FTS5 com fallback LIKE). */
  _matchIds(query) {
    if (!this.fts) {
      const terms = splitTerms(query);
      if (!terms.length) return [];
      const conditions = terms.map(() => '(content LIKE ? OR key LIKE ?)').join(' OR ');
      const params = terms.flatMap((term) => [`%${term}%`, `%${term}%`]);
      return this.db
        .prepare(`SELECT id FROM memories WHERE deleted_at IS NULL AND (${conditions}) LIMIT 300`)
        .all(...params)
        .map((row) => Number(row.id));
    }
    for (const mode of ['and', 'or']) {
      const expression = ftsExpression(query, mode);
      if (!expression) return [];
      try {
        const rows = this.db
          .prepare('SELECT rowid AS id FROM memories_fts WHERE memories_fts MATCH ? LIMIT 300')
          .all(expression);
        if (rows.length) return rows.map((row) => Number(row.id));
      } catch {
        // expressão inválida para o FTS: tenta o modo seguinte
      }
    }
    return [];
  }

  /** Listagem paginada para a UI (ordem estável por atualização). */
  list(input = {}) {
    this._checkStale();
    const limit = clampInt(input.limit, 1, 200, 50);
    const offset = Math.max(0, clampInt(input.offset, 0, 1000000, 0));
    const scope = String(input.scope || 'all').toLowerCase();
    const project = this.projectFor(input.project);
    const type = String(input.type || '').trim();
    const query = String(input.q || input.query || '').trim();

    const where = [];
    const params = [];
    if (!input.includeDeleted) where.push('deleted_at IS NULL');
    if (scope === 'global') where.push("scope = 'global'");
    else if (scope === 'session' || scope === 'agent') {
      where.push('scope = ?');
      params.push(scope);
    } else if (scope === 'project') {
      // Mesma semântica de search()/digest(): projeto + globais.
      where.push("(project = ? OR scope = 'global')");
      params.push(project.id);
    } else if (input.project && project.id) {
      // Filtro de projeto da UI: mostra o projeto escolhido + globais.
      where.push("(project = ? OR scope = 'global')");
      params.push(project.id);
    }
    if (type) {
      where.push('type = ?');
      params.push(type);
    }

    if (query) {
      const ids = this._matchIds(query);
      if (!ids.length) {
        return { total: 0, items: [], scope, project: project.id, query, limit, offset };
      }
      where.push(`id IN (${ids.map(() => '?').join(', ')})`);
      params.push(...ids);
    }

    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total =
      Number(this.db.prepare(`SELECT COUNT(*) AS n FROM memories ${clause}`).get(...params)?.n) || 0;
    const rows = this.db
      .prepare(`SELECT * FROM memories ${clause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);

    return { total, items: rows.map((row) => this._row(row)), scope, project: project.id, query, limit, offset };
  }

  /** Uma memória pelo id (inclui soft-deleted, para inspeção). */
  get(id) {
    this._checkStale();
    const numeric = Number.parseInt(id, 10);
    if (!Number.isFinite(numeric)) throw new Error('id inválido');
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(numeric);
    return row ? this._row(row) : null;
  }

  /** Edição parcial vinda da UI. Reaproveita as mesmas regras de save(). */
  update(id, patch = {}) {
    const numeric = Number.parseInt(id, 10);
    if (!Number.isFinite(numeric)) throw new Error('id inválido');
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ? AND deleted_at IS NULL').get(numeric);
    if (!row) throw new Error(`memória #${numeric} não encontrada`);

    const sets = [];
    const params = [];

    if (patch.content !== undefined) {
      const redacted = redactSecrets(String(patch.content ?? ''));
      const content = redacted.text;
      if (!content.trim()) throw new Error('content não pode ser vazio');
      if (content.length > 8000) throw new Error('content muito longo (máx. 8000 caracteres)');
      sets.push('content = ?');
      params.push(content);
    }
    const effectiveType = patch.type !== undefined
      ? normalizeKey(patch.type).slice(0, 40) || 'fact'
      : row.type;
    if (patch.key !== undefined || (effectiveType === 'constraint' && !CONSTRAINT_PREFIX.test(row.key))) {
      const key = normalizedKey(effectiveType, patch.key !== undefined ? patch.key : row.key).slice(0, 160);
      if (!key) throw new Error('key não pode ser vazia');
      sets.push('key = ?');
      params.push(key);
    }
    if (patch.type !== undefined) {
      sets.push('type = ?');
      params.push(effectiveType);
    }
    const effectiveScope = patch.scope !== undefined ? String(patch.scope).toLowerCase() : row.scope;
    if (patch.scope !== undefined) {
      if (!SCOPES.has(effectiveScope)) throw new Error(`scope inválido: ${effectiveScope}`);
      sets.push('scope = ?');
      params.push(effectiveScope);
    }
    if (patch.scope !== undefined || patch.project !== undefined) {
      const project = patch.project !== undefined ? this.projectFor(patch.project) : null;
      sets.push('project = ?', 'project_label = ?');
      params.push(
        effectiveScope === 'global' ? '' : project ? project.id : row.project,
        effectiveScope === 'global' ? '' : project ? project.label : row.project_label,
      );
    }
    if (patch.files !== undefined) {
      const files = (Array.isArray(patch.files) ? patch.files : [])
        .map(safeRelativePath)
        .filter(Boolean)
        .slice(0, 20);
      sets.push('files = ?', 'file_hash = ?', 'stale = 0');
      params.push(JSON.stringify(files), this._hashFiles(files));
    }
    if (patch.stale !== undefined) {
      sets.push('stale = ?');
      params.push(clampInt(patch.stale, 0, 2, 0));
    }
    if (patch.pins !== undefined) {
      sets.push('pins = ?');
      params.push(clampInt(patch.pins, 0, 5, 0));
    }
    if (!sets.length) return this._row(row);

    sets.push('updated_at = ?');
    params.push(nowSec(), numeric);
    try {
      this.db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    } catch (error) {
      if (/UNIQUE/i.test(String(error?.message || ''))) {
        throw new Error('já existe memória com esse (escopo, projeto, chave)');
      }
      throw error;
    }
    return this.get(numeric);
  }

  /** Projetos conhecidos, para o filtro da UI. */
  projects() {
    return this.db
      .prepare(
        `SELECT project, project_label, COUNT(*) AS n FROM memories
         WHERE deleted_at IS NULL AND project <> ''
         GROUP BY project ORDER BY n DESC, project_label ASC LIMIT 100`,
      )
      .all()
      .map((row) => ({ id: row.project, label: row.project_label || row.project, count: Number(row.n) }));
  }

  /** Tipos em uso, para o filtro da UI. */
  types() {
    return this.db
      .prepare(
        `SELECT type, COUNT(*) AS n FROM memories WHERE deleted_at IS NULL
         GROUP BY type ORDER BY n DESC, type ASC LIMIT 100`,
      )
      .all()
      .map((row) => ({ type: row.type, count: Number(row.n) }));
  }

  stats() {
    const rows = this.db
      .prepare('SELECT scope, COUNT(*) AS n FROM memories WHERE deleted_at IS NULL GROUP BY scope')
      .all();
    return {
      byScope: Object.fromEntries(rows.map((row) => [row.scope, Number(row.n)])),
      fts: this.fts,
      ftsError: this.ftsError,
      project: this.defaultProject.id,
    };
  }

  exportAll() {
    return this.db.prepare('SELECT * FROM memories ORDER BY id').all();
  }

  importRecords(records, source = 'import') {
    if (!Array.isArray(records)) throw new Error('registros devem ser um array');
    let created = 0;
    let updated = 0;
    let skipped = 0;
    const find = this.db
      .prepare('SELECT id, content FROM memories WHERE scope = ? AND project = ? AND key = ? AND deleted_at IS NULL');
    const insert = this.db
      .prepare(
        `INSERT INTO memories
         (key, content, type, scope, project, project_label, source, files, file_hash,
          pins, uses, created_at, updated_at, deleted_at, stale)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
    const change = this.db.prepare(
      'UPDATE memories SET content = ?, updated_at = ?, uses = ?, pins = ? WHERE id = ?',
    );

    // Aceita tanto registros do memory7 (snake_case) quanto o export da UI
    // (camelCase), para que export → import seja uma ida e volta sem perdas.
    const pick = (rec, ...keys) => {
      for (const key of keys) if (rec?.[key] != null) return rec[key];
      return undefined;
    };
    const positive = (value, fallback) => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 ? number : fallback;
    };

    for (const record of records) {
      const content = String(record?.content ?? record?.text ?? record?.note ?? '').trim();
      if (!content) {
        skipped++;
        continue;
      }
      const redacted = redactSecrets(content);
      const value = redacted.text || '[redacted]';
      const scope = SCOPES.has(String(record.scope || '')) ? String(record.scope) : 'project';
      const type = normalizeKey(record.type || 'fact').slice(0, 40) || 'fact';
      const key = normalizedKey(type, record.key || `auto:${hashText(value).slice(0, 16)}`).slice(0, 160);
      const label = String(pick(record, 'project_label', 'projectLabel', 'project') || '');
      const project = scope === 'global'
        ? ''
        : label
          ? this._makeProject(label).id
          : this.defaultProject.id;
      const createdAt = positive(pick(record, 'created_at', 'createdAt'), nowSec());
      const updatedAt = positive(pick(record, 'updated_at', 'updatedAt'), createdAt);
      const deletedValue = pick(record, 'deleted_at', 'deletedAt');
      const deletedAt = deletedValue != null && Number.isFinite(Number(deletedValue))
        ? Number(deletedValue)
        : null;

      let files = [];
      const rawFiles = record.files;
      if (Array.isArray(rawFiles)) files = rawFiles;
      else if (typeof rawFiles === 'string') {
        try {
          const parsed = JSON.parse(rawFiles);
          if (Array.isArray(parsed)) files = parsed;
        } catch {
          // arquivo corrompido: descarta as âncoras deste registro
        }
      }
      files = files.map(safeRelativePath).filter(Boolean).slice(0, 20);

      const existing = find.get(scope, project, key);
      if (existing) {
        if (existing.content === value) {
          skipped++;
          continue;
        }
        change.run(value, updatedAt, positive(record.uses, 0), positive(record.pins, 0), existing.id);
        updated++;
        continue;
      }
      insert.run(
        key,
        value,
        type,
        scope,
        project,
        scope === 'global' ? '' : truncate(label, 120),
        String(record.source || source),
        JSON.stringify(files),
        String(pick(record, 'file_hash', 'fileHash') || ''),
        positive(record.pins, 0),
        positive(record.uses, 0),
        createdAt,
        updatedAt,
        deletedAt,
        positive(record.stale, 0),
      );
      created++;
    }
    return { created, updated, skipped };
  }

  close() {
    this.db.close();
  }
}
