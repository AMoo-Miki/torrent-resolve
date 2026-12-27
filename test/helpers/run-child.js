/** Runs a helper script in its own process, so that a freeze or a crash there fails only one test. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * @param {string} script file name in this folder
 * @param {string[]} args
 * @param {{ memoryMb?: number, timeoutMs?: number }} [limits]
 * @returns {Promise<any>} what the script printed, parsed as JSON
 */
export async function runChild(script, args, { memoryMb = 256, timeoutMs = 60_000 } = {}) {
  const path = fileURLToPath(new URL(script, import.meta.url));
  const child = spawn(process.execPath, [`--max-old-space-size=${memoryMb}`, path, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // Measuring coverage makes the child several times slower, and tests put a limit on its time.
    env: { ...process.env, NODE_V8_COVERAGE: undefined },
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  const timer = setTimeout(() => child.kill(), timeoutMs);
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  }).finally(() => clearTimeout(timer));
  assert.equal(code, 0, `${script} ${args.join(' ')} exited with ${code}\n${errors.slice(-2000)}`);
  return JSON.parse(output);
}
