import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

// `prepare` runs on every local `npm install`, including in checkouts that have no .git at all
// (a CI artifact, an extracted tarball). simple-git-hooks exits non-zero there, which would fail
// the install over a hook nobody asked for. Absent .git, skipping is the right outcome, so check
// first rather than swallowing the error afterward.
const projectRoot = fileURLToPath(new URL('..', import.meta.url));
const dotGit = statSync(new URL('../.git', import.meta.url), { throwIfNoEntry: false });
if (!dotGit) process.exit(0);

// In a worktree, `.git` is a file naming a folder that belongs to the main checkout. simple-git-hooks follows it, so
// installing from here would write this branch's hooks over those of the main checkout, which other work may depend on.
// A worktree already runs the main checkout's hooks, so there is nothing to install.
if (dotGit.isFile()) {
  console.log(
    '.git is a file: the git hooks are not installed from here, and a worktree uses those of the main checkout.',
  );
  process.exit(0);
}

// Called in-process rather than by shelling out to its CLI. Spawning it needs a shell on Windows
// to resolve the .cmd wrapper, and passing arguments through a shell is deprecated in Node 22
// because they get concatenated instead of escaped.
const { setHooksFromConfig, skipInstall } = createRequire(import.meta.url)('simple-git-hooks');
if (skipInstall()) process.exit(0);

await setHooksFromConfig(projectRoot);
