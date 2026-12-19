// Make the adapter's scoped gates (`build`, `typecheck`, `test`) self-sufficient:
// the adapter's sources and tests import the workspace packages through their
// built `lib/` entry points, so build core/store/client first when their libs are
// missing (a fresh worktree). When the libs already exist (root `pnpm build`),
// this is a fast no-op.
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(packageRoot, '..', '..');

const prerequisites = [
  { label: 'core', lib: join(repoRoot, 'packages', 'core', 'lib', 'index.js'), filter: '@agenticos/tessera-core' },
  { label: 'store-sqlite', lib: join(repoRoot, 'packages', 'store-sqlite', 'lib', 'index.js'), filter: '@agenticos/tessera-store-sqlite' },
  { label: 'client', lib: join(repoRoot, 'packages', 'client', 'lib', 'index.js'), filter: '@agenticos/tessera-client' },
];

for (const prerequisite of prerequisites) {
  if (existsSync(prerequisite.lib)) continue;
  console.log(`[tessera-dsh] building ${prerequisite.label} (missing ${prerequisite.lib})`);
  const result = spawnSync('pnpm', ['--filter', prerequisite.filter, 'run', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    console.error(`[tessera-dsh] failed to build ${prerequisite.label}; run: pnpm --filter ${prerequisite.filter} run build`);
    process.exit(result.status ?? 1);
  }
}
