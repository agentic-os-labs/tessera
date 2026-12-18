#!/usr/bin/env node
/**
 * Enforces the Tessera Core boundary from the build plan:
 * no harness, database-engine, cloud-provider or model-vendor imports/code in core.
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const coreSrc = join(root, 'packages', 'core', 'src');
const coreManifest = join(root, 'packages', 'core', 'package.json');

const forbiddenSpecifiers = [
  /^@deepseek-ai\//,
  /^dsh-/,
  /^@?cordis(?:\/|$)/,
  /^node:sqlite$/,
  /^better-sqlite3$/,
  /^sqlite3$/,
  /^sql\.js$/,
  /^pg$/,
  /^mysql2?$/,
  /^mongodb$/,
  /^@prisma\//,
  /^drizzle-orm$/,
  /^@cloudflare\//,
  /^cloudflare$/,
  /^wrangler$/,
  /^@aws-sdk\//,
  /^@google-cloud\//,
  /^@azure\//,
  /^firebase/,
  /^@supabase\//,
  /^@langchain\//,
  /^langsmith$/,
];

const forbiddenRuntimePatterns = [
  { name: 'process.cwd ambient project', pattern: /\bprocess\.cwd\s*\(/ },
  { name: 'SQLite driver API', pattern: /\bnew\s+DatabaseSync\b|\bfrom\s+['"]node:sqlite['"]/ },
];

const failures = [];

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) files.push(...walk(full));
    else if (['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs'].includes(extname(full))) files.push(full);
  }
  return files;
}

if (!existsSync(coreSrc)) {
  console.error('check-boundary: missing packages/core/src');
  process.exit(1);
}

for (const file of walk(coreSrc)) {
  const source = readFileSync(file, 'utf8');
  const rel = relative(root, file).replaceAll('\\', '/');
  const importPattern = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(importPattern)) {
    const specifier = match[1];
    if (forbiddenSpecifiers.some((pattern) => pattern.test(specifier))) {
      failures.push(`${rel}: forbidden import "${specifier}"`);
    }
  }
  for (const { name, pattern } of forbiddenRuntimePatterns) {
    if (pattern.test(source)) failures.push(`${rel}: forbidden runtime pattern (${name})`);
  }
}

const manifest = JSON.parse(readFileSync(coreManifest, 'utf8'));
for (const field of ['dependencies', 'peerDependencies']) {
  const deps = manifest[field];
  if (deps && Object.keys(deps).length > 0) {
    for (const dep of Object.keys(deps)) {
      if (forbiddenSpecifiers.some((pattern) => pattern.test(dep))) {
        failures.push(`packages/core/package.json: forbidden ${field} "${dep}"`);
      }
    }
    // Core currently has no runtime dependencies at all; keep the boundary strict until a decision changes it.
    failures.push(`packages/core/package.json: ${field} must be empty in Phase 0 (found ${Object.keys(deps).join(', ')})`);
  }
}

if (failures.length > 0) {
  console.error('Tessera boundary check FAILED:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log('Tessera boundary check OK: core has no harness, database-engine, cloud-provider or model-vendor imports.');
