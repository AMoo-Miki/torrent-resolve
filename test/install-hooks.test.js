import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/install-hooks.js', import.meta.url));
const TIME_LIMIT_MS = 30_000;

/**
 * A throwaway checkout holding a copy of the script and a stand-in for simple-git-hooks, so that no case can reach the
 * hooks of this repository. The stand-in writes down every folder it is asked to install into.
 *
 * @param {import('node:test').TestContext} t
 * @param {{ rejects?: boolean }} [options]
 */
function makeCheckout(t, { rejects = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'install-hooks-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  mkdirSync(join(root, 'scripts'));
  copyFileSync(SCRIPT, join(root, 'scripts', 'install-hooks.js'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));

  const standIn = join(root, 'node_modules', 'simple-git-hooks');
  const callLog = join(root, 'calls.log');
  mkdirSync(standIn, { recursive: true });
  writeFileSync(join(standIn, 'package.json'), JSON.stringify({ type: 'commonjs', main: 'index.js' }));
  writeFileSync(
    join(standIn, 'index.js'),
    `const { appendFileSync } = require('node:fs');
exports.skipInstall = () => false;
exports.setHooksFromConfig = async (folder) => {
  appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(folder) + '\\n');
  ${rejects ? "throw new Error('stand-in rejects');" : ''}
};
`,
  );

  return {
    root,
    run: () =>
      spawnSync(process.execPath, [join(root, 'scripts', 'install-hooks.js')], {
        cwd: root,
        encoding: 'utf8',
        timeout: TIME_LIMIT_MS,
      }),
    /** @returns {string[]} */
    calls: () =>
      existsSync(callLog)
        ? readFileSync(callLog, 'utf8')
            .trimEnd()
            .split('\n')
            .map((line) => JSON.parse(line))
        : [],
  };
}

test('without .git, succeeds silently and installs nothing', (t) => {
  const checkout = makeCheckout(t);

  const result = checkout.run();

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.deepEqual(checkout.calls(), []);
});

test('with a .git folder, installs the hooks of that checkout once', (t) => {
  const checkout = makeCheckout(t);
  mkdirSync(join(checkout.root, '.git'));

  const result = checkout.run();

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    checkout.calls().map((folder) => resolve(folder)),
    [checkout.root],
  );
});

test('with a .git file, as in a worktree, installs nothing and says so in one line', (t) => {
  const checkout = makeCheckout(t);
  writeFileSync(join(checkout.root, '.git'), `gitdir: ${join(checkout.root, 'main', '.git', 'worktrees', 'unit')}\n`);

  const result = checkout.run();

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(checkout.calls(), []);
  assert.match(result.stdout, /^[^\n]*hooks are not installed from here[^\n]*worktree[^\n]*main checkout[^\n]*\n$/);
  assert.equal(result.stderr, '');
});

test('fails the install when installing the hooks fails', (t) => {
  const checkout = makeCheckout(t, { rejects: true });
  mkdirSync(join(checkout.root, '.git'));

  const result = checkout.run();

  // A number, so that a child killed at the time limit does not count as the failure.
  assert.equal(typeof result.status, 'number');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /stand-in rejects/);
  assert.equal(checkout.calls().length, 1);
});
