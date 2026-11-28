import { createHash } from 'node:crypto';

export function hashText(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** Approximation volontairement conservadora: ~4 caracteres por token. */
export function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

export function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export function normalizeKey(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 160);
}

const STOPWORDS = new Set([
  'a', 'e', 'i', 'o', 'u', 'as', 'os', 'is', 'os', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na',
  'nos', 'nas', 'um', 'uma', 'uns', 'umas', 'que', 'qual', 'quais', 'como', 'por', 'para', 'com',
  'sem', 'the', 'and', 'for', 'with', 'from', 'this', 'that', 'what', 'how', 'porque', 'onde',
  'meu', 'minha', 'seu', 'sua', 'ele', 'ela', 'foi', 'ser', 'sao', 'são', 'tem', 'ter',
]);

export function splitTerms(query, max = 12) {
  const normalized = String(query ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!normalized) return [];
  const terms = normalized
    .split(' ')
    .filter((term) => term.length > 1 && !STOPWORDS.has(term));
  return [...new Set(terms)].slice(0, max);
}

/** Expressão MATCH para FTS5; termos já são alfanuméricos, então aspas são seguras. */
export function ftsExpression(query, mode = 'and') {
  const terms = splitTerms(query);
  if (!terms.length) return '';
  const quoted = terms.map((term) => `"${term}"*`);
  return quoted.join(mode === 'or' ? ' OR ' : ' AND ');
}

const SECRET_PATTERNS = [
  { re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g, replacement: '[redacted]' },
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[redacted]' },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: '[redacted]' },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replacement: '[redacted]' },
  { re: /\bhttps?:\/\/[^/\s:@]+:[^/@\s]+@/g, replacement: '[redacted]@' },
  { re: /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token| bearer |password|passwd|secret)\b\s*[:=]\s*["']?)([^\s"',;]{6,})/gi, replacement: '$1[redacted]' },
];

function looksHighEntropy(value) {
  return value.length >= 40 && /[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value) && !/\s/.test(value);
}

/**
 * Remove credenciais óbvias antes de gravar. Nunca promete perfeição: a regra
 * global continua sendo "não salve segredos".
 */
export function redactSecrets(text) {
  let output = String(text ?? '');
  let redacted = false;
  for (const pattern of SECRET_PATTERNS) {
    const next = output.replace(pattern.re, (...args) => {
      redacted = true;
      const match = args[0];
      if (pattern.replacement.includes('$1')) {
        return pattern.replacement.replace('$1', args[1] ?? '');
      }
      return pattern.replacement;
    });
    output = next;
  }
  output = output.replace(/\b[A-Za-z0-9+/]{40,}={0,2}\b/g, (match) => {
    if (!looksHighEntropy(match)) return match;
    redacted = true;
    return '[redacted]';
  });
  return { text: output.trim(), redacted };
}

/** Caminhos relativos somente; bloqueia absolutos, unidades Windows e '..'. */
export function safeRelativePath(value) {
  let candidate = String(value ?? '').replace(/\\/g, '/').trim();
  if (!candidate || candidate.length > 500 || candidate.includes('\0')) return null;
  if (/^[a-zA-Z]:/.test(candidate) || candidate.startsWith('/')) return null;
  const parts = candidate.split('/');
  if (parts.some((part) => part === '..' || part === '.')) return null;
  const clean = parts.filter(Boolean).join('/');
  return clean || null;
}

export function truncate(text, maxChars) {
  const value = String(text ?? '');
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}
