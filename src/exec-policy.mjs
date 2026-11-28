import os from 'node:os';
import path from 'node:path';

// Nada aqui usa shell: o agente sempre chama spawn(command, args) sem shell=true.
const SENSITIVE =
  /(^|\/)\.env(\.|$)|(^|\/)\.(ssh|aws|gnupg)(\/|$)|(^|\/)(id_rsa|id_ed25519|credentials|\.netrc)(\.|$)|(\.pem|\.key|\.p12|\.pfx|\.jks)$/i;

const POLICIES = {
  pwd: { maxArgs: 0 },
  echo: { maxArgs: 16 },
  ls: { maxArgs: 10, pathArgs: true },
  cat: { maxArgs: 10, pathArgs: true },
  head: { maxArgs: 10, pathArgs: true },
  tail: { maxArgs: 10, pathArgs: true },
  find: { maxArgs: 16, pathArgs: true, deny: ['-exec', '-execdir', '-delete', '-ok'] },
  grep: { maxArgs: 16, pathArgs: true },
  rg: { maxArgs: 16, pathArgs: true },
  which: { maxArgs: 8 },
  git: {
    subcommands: [
      'status', 'log', 'diff', 'show', 'branch', 'remote', 'rev-parse',
      'ls-files', 'tag', 'worktree', 'config', 'add', 'commit', 'fetch',
    ],
    deny: ['--global', '--system', '--file', '--exec-path', '--git-dir', '--work-tree'],
    maxArgs: 24,
  },
  node: { maxArgs: 16 },
  npm: { subcommands: ['test', 'run', 'ls', 'list', 'view', 'install', 'ci'], maxArgs: 20 },
  pnpm: { subcommands: ['test', 'run', 'list', 'install', 'exec'], maxArgs: 20 },
  docker: {
    subcommands: ['version', 'ps', 'logs', 'inspect', 'compose'],
    deny: ['run', 'exec', 'system', 'container', 'image', 'volume', 'network', 'prune', 'rm', 'rmi'],
    maxArgs: 24,
  },
  opencode: { subcommands: ['mcp', 'list', 'debug', '--version', '-v'], maxArgs: 16 },
  curl: { maxArgs: 12, deny: ['-X', '--request', '-d', '--data', '--upload-file', '-F'] },
  'xdg-open': { maxArgs: 2 },
  systemctl: {
    subcommands: ['status', 'enable', 'start', 'restart', 'is-enabled', 'is-active', 'show', 'list-units', 'daemon-reload'],
    deny: ['--system', '--global'],
    maxArgs: 12,
  },
  loginctl: {
    subcommands: ['enable-linger', 'disable-linger', 'show-user', 'list-sessions'],
    maxArgs: 8,
  },
  'warp-cli': {
    subcommands: ['status', 'connect', 'disconnect', 'set-mode', 'get-mode', 'rotation', 'tunnel', 'dns', 'help'],
    deny: ['delete-settings', 'reset', 'set-custom-endpoint', 'set-interface-name'],
    maxArgs: 12,
  },
  ip: { subcommands: ['addr', 'route', 'link', 'rule'], maxArgs: 16 },
  resolvectl: { subcommands: ['status', 'query'], maxArgs: 12 },
};

export function defaultRoots() {
  const home = os.homedir();
  return [
    path.join(home, 'memory-bridge'),
    path.join(home, '.config', 'opencode'),
    path.join(home, '.config', 'systemd', 'user'),
    path.join(home, 'HD', 'github-personal', 'financial-control'),
  ];
}

export function parseRoots(value) {
  const list = String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) =>
      path.resolve(item.startsWith('~/') || item === '~'
        ? path.join(os.homedir(), item.slice(1))
        : item),
    );
  return list.length ? [...new Set(list)] : defaultRoots();
}

export function isSensitive(filePath) {
  return SENSITIVE.test(String(filePath));
}

export function resolveAllowedPath(input, roots, options = {}) {
  const raw = String(input ?? '');
  if (!raw.trim()) throw new Error('caminho vazio');
  if (raw.includes('\0')) throw new Error('caminho com caractere inválido');
  if (/^[a-zA-Z]:[\\/]/.test(raw)) throw new Error('caminho absoluto Windows não permitido');
  const expanded = raw === '~' || raw.startsWith('~/')
    ? path.join(os.homedir(), raw.slice(1))
    : raw;
  const target = path.resolve(expanded);
  const allowed = roots.find((root) => target === root || target.startsWith(root + path.sep));
  if (!allowed) throw new Error('fora das pastas permitidas');
  if (isSensitive(target)) throw new Error('arquivo sensível bloqueado');
  return target;
}

export function validateCommand(command, args, roots) {
  const name = String(command ?? '').trim();
  const policy = POLICIES[name];
  if (!policy) throw new Error(`comando não permitido: ${name || '(vazio)'}`);

  const list = Array.isArray(args) ? args : [];
  if (list.length > (policy.maxArgs ?? 12)) throw new Error('argumentos demais');
  for (const arg of list) {
    if (typeof arg !== 'string') throw new Error('argumento inválido');
    if (arg.length > 512) throw new Error('argumento muito longo');
    if (arg.includes('\0')) throw new Error('argumento com caractere inválido');
  }

  if (policy.subcommands?.length) {
    const sub = list.find((arg) => !arg.startsWith('-')) ?? '';
    if (!policy.subcommands.some((item) => sub === item || sub.startsWith(item + '-'))) {
      throw new Error(`subcomando não permitido para ${name}: ${sub || '(nenhum)'}`);
    }
  }

  for (const bad of policy.deny ?? []) {
    if (list.some((arg) => arg === bad || arg.startsWith(bad + '='))) {
      throw new Error(`argumento bloqueado: ${bad}`);
    }
  }

  // node -e / --eval seria execução arbitrária, equivalente ao shell que queremos evitar.
  if (name === 'node' && list.some((arg) => arg.startsWith('-') && !['--version', '-v'].includes(arg))) {
    throw new Error('flags de node não permitidas');
  }
  if (name === 'docker' && list.some((arg) => ['-v', '--volume', '--mount', '-e', '--env'].includes(arg))) {
    throw new Error('montagem/env do docker bloqueado');
  }
  if (name === 'xdg-open') {
    const target = list[0] ?? '';
    if (!/^https?:\/\//i.test(target)) throw new Error('xdg-open aceita apenas http(s)');
  }

  if (policy.pathArgs) {
    for (const arg of list) {
      if (/^(\/|\.\.?\/|~\/)/.test(arg)) resolveAllowedPath(arg, roots);
    }
  }

  return { command: name, args: list };
}

export function truncateOutput(text, max = 16000) {
  const value = String(text ?? '');
  return value.length <= max ? value : `${value.slice(0, max)}\n…[truncado ${value.length - max} chars]`;
}
