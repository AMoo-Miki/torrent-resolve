/** Runs code in its own process, so that a freeze or a crash there fails only one test. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * @param {string[]} args for Node
 * @param {{ memoryMb: number, timeoutMs: number }} limits
 * @returns {Promise<{ output: string, failure: string|null }>} `failure` is null if it ran to its end
 */
async function runNode(args, { memoryMb, timeoutMs }) {
  const child = spawn(process.execPath, [`--max-old-space-size=${memoryMb}`, ...args], {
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
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  }).finally(() => clearTimeout(timer));
  if (timedOut) return { output, failure: `still running after ${timeoutMs / 1000} seconds` };
  return { output, failure: code === 0 ? null : `exit code ${code}: ${errors.slice(-2000)}` };
}

/**
 * @param {string} script file name in this folder
 * @param {string[]} args
 * @param {{ memoryMb?: number, timeoutMs?: number }} [limits]
 * @returns {Promise<any>} what the script printed, parsed as JSON
 */
export async function runChild(script, args, { memoryMb = 256, timeoutMs = 60_000 } = {}) {
  const path = fileURLToPath(new URL(script, import.meta.url));
  const { output, failure } = await runNode([path, ...args], { memoryMb, timeoutMs });
  assert.equal(failure, null, `${script} ${args.join(' ')}`);
  return JSON.parse(output);
}

/**
 * Runs a module given as text, which prints one JSON value per line. What it printed before it was
 * stopped is kept.
 * @param {string} source
 * @param {string[]} [args] found by the module from `process.argv[1]` on
 * @returns {Promise<{ results: any[], failure: string|null }>}
 */
export async function runSource(source, args = []) {
  const limits = { memoryMb: 256, timeoutMs: 30_000 };
  const { output, failure } = await runNode(['--input-type=module', '-e', source, ...args], limits);
  const lines = output.split('\n').slice(0, -1);
  return { results: lines.map((line) => JSON.parse(line)), failure };
}
