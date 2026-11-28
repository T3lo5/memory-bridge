import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {
  defaultRoots,
  parseRoots,
  resolveAllowedPath,
  truncateOutput,
  validateCommand,
} from '../src/exec-policy.mjs';

const roots = defaultRoots();
let pass = 0;
const ok = (name, fn) => {
  fn();
  pass++;
  console.log(`ok - ${name}`);
};

ok('roots padrão incluem o projeto e a config do OpenCode', () => {
  assert.ok(roots.includes(path.join(os.homedir(), 'memory-bridge')));
  assert.ok(roots.includes(path.join(os.homedir(), '.config', 'opencode')));
});

ok('parseRoots expande ~ e remove duplicatas', () => {
  const parsed = parseRoots('~/memory-bridge, ~/memory-bridge');
  assert.equal(parsed.length, 1);
  assert.ok(parsed[0].startsWith(os.homedir()));
});

ok('caminho relativo dentro do root é aceito', () => {
  assert.equal(resolveAllowedPath('src/server.mjs', roots), path.join(roots[0], 'src', 'server.mjs'));
});

ok('caminho com .. para fora é bloqueado', () => {
  assert.throws(() => resolveAllowedPath('../../etc/passwd', roots), /fora das pastas/);
});

ok('arquivo sensível é bloqueado', () => {
  assert.throws(() => resolveAllowedPath(path.join(roots[0], '.env'), roots), /sensível/);
});

ok('caminho absoluto Windows é bloqueado', () => {
  assert.throws(() => resolveAllowedPath('C:\\Users\\x', roots), /Windows/);
});

ok('node com script é aceito', () => {
  assert.deepEqual(validateCommand('node', ['src/server.mjs'], roots), {
    command: 'node',
    args: ['src/server.mjs'],
  });
});

ok('node -e é bloqueado', () => {
  assert.throws(() => validateCommand('node', ['-e', 'process.exit(1)'], roots), /flags de node/);
});

ok('sh -c é bloqueado', () => {
  assert.throws(() => validateCommand('sh', ['-c', 'echo oi'], roots), /não permitido/);
});

ok('docker run é bloqueado', () => {
  assert.throws(() => validateCommand('docker', ['run', '-v', '/:/host'], roots), /subcomando|bloqueado/);
});

ok('docker compose logs é aceito', () => {
  assert.equal(validateCommand('docker', ['compose', 'logs', '-f'], roots).command, 'docker');
});

ok('git status é aceito', () => {
  assert.equal(validateCommand('git', ['status', '--short'], roots).command, 'git');
});

ok('find -exec é bloqueado', () => {
  assert.throws(() => validateCommand('find', ['.', '-exec', 'rm', '{}', ';'], roots), /bloqueado/);
});

ok('xdg-open só aceita http(s)', () => {
  assert.throws(() => validateCommand('xdg-open', ['file:///etc/passwd'], roots), /http/);
  assert.equal(validateCommand('xdg-open', ['https://example.com'], roots).command, 'xdg-open');
});

ok('systemctl --user é aceito', () => {
  assert.equal(validateCommand('systemctl', ['--user', 'status', 'memory-exec-agent.service'], roots).command, 'systemctl');
});

ok('systemctl --system é bloqueado', () => {
  assert.throws(() => validateCommand('systemctl', ['--system', 'restart', 'docker'], roots), /bloqueado/);
});

ok('warp-cli status é aceito', () => {
  assert.equal(validateCommand('warp-cli', ['status'], roots).command, 'warp-cli');
});

ok('warp-cli delete-settings é bloqueado', () => {
  assert.throws(() => validateCommand('warp-cli', ['delete-settings'], roots), /bloqueado|subcomando/);
});

ok('truncateOutput limita e avisa', () => {
  const result = truncateOutput('a'.repeat(200), 50);
  assert.ok(result.includes('[truncado'));
  assert.ok(result.length < 120);
});

console.log(`\n${pass} checagens passaram`);
