import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const testsDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(testsDir, '..');
const repoRoot = resolve(packageRoot, '..', '..');

const manifest = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
  files?: string[];
  [key: string]: unknown;
};
const locale = JSON.parse(readFileSync(resolve(packageRoot, 'locale', 'en.json'), 'utf8')) as {
  meta?: { title?: string; description?: string; detail?: string };
};
const meta = locale.meta ?? {};
const iconPath = resolve(packageRoot, 'icon.svg');
const previewPath = resolve(packageRoot, 'docs', 'preview.svg');
const detailPath = resolve(packageRoot, 'docs', 'DETAIL.md');
const icon = readFileSync(iconPath, 'utf8');
const preview = readFileSync(previewPath, 'utf8');
const detail = readFileSync(detailPath, 'utf8');
const iconStat = lstatSync(iconPath);
const previewStat = lstatSync(previewPath);
const detailStat = lstatSync(detailPath);
const files = manifest.files ?? [];

/** WCAG relative luminance of a `#rrggbb` colour. */
function luminance(hex: string): number {
  const channels = [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16) / 255);
  const linear = channels.map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
}

/** WCAG contrast ratio between two `#rrggbb` colours. */
function contrastRatio(a: string, b: string): number {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Read an XML attribute from a single SVG element string (never matches `rx` for `x`). */
function attrOf(tag: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag);
  return match?.[1];
}

/** Minimal npm-pack `files` matcher: directory entries cover their subtree, `*` matches one segment. */
function packedBy(entries: string[], relPath: string): boolean {
  return entries.some((entry) => {
    const clean = entry.replace(/^\.\//, '').replace(/\/$/, '');
    if (!clean.includes('*')) return relPath === clean || relPath.startsWith(`${clean}/`);
    const pattern = clean.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
    return new RegExp(`^${pattern}$`).test(relPath);
  });
}

const FORBIDDEN_SVG_ELEMENTS = [
  'text', 'tspan', 'textPath', 'style', 'image', 'foreignObject', 'script',
  'iframe', 'object', 'embed', 'audio', 'video', 'animate', 'animateTransform',
  'animateMotion', 'set', 'use', 'a', 'link', 'meta', 'base',
];

/**
 * Self-contained, text-free geometry: the SVG namespace is the only URI; there are no
 * stylesheets, raster/image elements, scripts, event handlers, animations, external or
 * local `url(...)` references, foreign object embeds, or entities.
 */
function assertSelfContainedSvg(svg: string): void {
  expect(svg).toMatch(/^<svg\b[^>]*\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  expect(svg.trimEnd().endsWith('</svg>')).toBe(true);

  const body = svg.replace(/\sxmlns(?::[A-Za-z0-9_-]+)?="[^"]*"/g, '');
  expect(body).not.toMatch(/https?:\/\//i);
  expect(body).not.toMatch(/\b(?:xlink:)?href\s*=/i);
  expect(body).not.toMatch(/\bsrc\s*=/i);
  expect(body).not.toMatch(/url\s*\(/i);
  expect(body).not.toMatch(/@import|@font-face|javascript:|data:/i);
  expect(body).not.toMatch(/<!(?:DOCTYPE|ENTITY)/i);
  expect(body).not.toMatch(/\son[a-z]+\s*=/i);
  for (const tag of FORBIDDEN_SVG_ELEMENTS) {
    expect(body, `forbidden <${tag}> element`).not.toMatch(new RegExp(`<\\s*${tag}\\b`, 'i'));
  }
  expect(body).not.toMatch(/style\s*=/i);
}

/** Pixel padding guard: every rect/circle/path primitive in the feature image stays inside the canvas. */
function assertPathBounds(d: string, minX: number, maxX: number, minY: number, maxY: number): void {
  const tokens = d.match(/[A-Za-z]|-?\d+(?:\.\d+)?/g) ?? [];
  const commands = tokens.filter((token) => /^[A-Za-z]$/.test(token));
  // Only simple absolute geometry is used, so every coordinate can be checked.
  expect(commands.every((command) => ['M', 'L', 'H', 'V'].includes(command))).toBe(true);
  let index = 0;
  let command = '';
  let x = 0;
  let y = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (/^[A-Za-z]$/.test(token)) {
      command = token;
      index += 1;
      continue;
    }
    if (command === 'M' || command === 'L') {
      x = Number(tokens[index]);
      y = Number(tokens[index + 1]);
      index += 2;
    } else if (command === 'H') {
      x = Number(tokens[index]);
      index += 1;
    } else if (command === 'V') {
      y = Number(tokens[index]);
      index += 1;
    } else {
      throw new Error(`Unsupported SVG path command: ${command}`);
    }
    expect(x).toBeGreaterThanOrEqual(minX);
    expect(x).toBeLessThanOrEqual(maxX);
    expect(y).toBeGreaterThanOrEqual(minY);
    expect(y).toBeLessThanOrEqual(maxY);
  }
}

describe('locale display metadata (locale/en.json)', () => {
  it('uses a sentence-case English title and declares the one-image detail document', () => {
    expect(locale.meta).toBeTypeOf('object');
    expect(Object.keys(locale).sort()).toEqual(['meta']);
    expect(Object.keys(meta).sort()).toEqual(['description', 'detail', 'title']);
    expect(meta.title).toBe('Tessera');
    expect(meta.detail).toBe('docs/DETAIL.md');
    expect(typeof meta.description).toBe('string');
    expect(meta.description!.trim().length).toBeGreaterThan(600);
    expect(meta.description!.length).toBeLessThanOrEqual(4000);
    // No template copy, probe-era claims, or unresolved placeholders.
    expect(meta.description).not.toMatch(/tessera[_-]?probe|probe/i);
    expect(meta.description).not.toMatch(/demo mcp|my decoration|template|lorem ipsum|placeholder|\bTODO\b/i);
    expect(meta.description).not.toMatch(/tessera_probe|observationDir|observeOuter/i);
  });

  it('describes capability, exact tools/usage, data/privacy, added schema surface, limits and disabling', () => {
    const description = meta.description ?? '';
    // Capability + where it is installed/enabled (visible page label: Plugins > Add plugin).
    expect(description).toMatch(/Plugins page/);
    expect(description).toMatch(/Plugins > Add plugin/);
    expect(description).toMatch(/plugin_manager install_bundle/);
    expect(description).not.toMatch(/Plugin Manager/);
    expect(description).toMatch(/captures large successful text-only tool results/i);
    expect(description).toMatch(/read back exactly/i);
    expect(description).toMatch(/resume note/i);
    // "this workspace" is defined: workspace comes from the session working directory (or override).
    expect(description).toMatch(/A workspace is derived from the session's working directory/i);
    expect(description).toMatch(/workspaceId override/);
    expect(description).toMatch(/sessions in the same workspace share captured results/i);
    expect(description).toMatch(/checkpoints stay session-private/i);
    // Exact default and opt-in tool names + absence of ctx_execute.
    for (const tool of ['ctx_search', 'ctx_get', 'ctx_resume', 'ctx_stats', 'ctx_doctor', 'ctx_purge']) {
      expect(description).toContain(tool);
    }
    expect(description).toMatch(/no ctx_execute/i);
    expect(description).toMatch(/adminTools: true/);
    expect(description).toMatch(/execToolEnabled: true/);
    expect(description).toMatch(/dry run by default/i);
    // Added tool-schema surface.
    expect(description).toMatch(/three default tools are added to the model's tool schema on every request/i);
    expect(description).toMatch(/in a PTC root they appear as tool bindings/i);
    expect(description).toMatch(/admin tools add no schema surface while off/i);
    // Data location, privacy and remote mode.
    expect(description).toMatch(/<DSH_HOME>\/data\/tessera-dsh/);
    expect(description).toMatch(/~\/\.dsh\/data\/tessera-dsh/);
    expect(description).toMatch(/set dataDir or TESSERA_DSH_DATA_DIR/);
    expect(description).toMatch(/Tessera sends no telemetry/i);
    expect(description).toMatch(/unencrypted on disk/i);
    expect(description).toMatch(/remoteUrl and remoteToken/);
    expect(description).toMatch(/TESSERA_DSH_URL and TESSERA_DSH_TOKEN/);
    expect(description).toMatch(/automatic resume-note checkpoint load on session start\/resume/i);
    expect(description).toMatch(/usage\/ledger recording go to that Tessera service with the bearer token/i);
    expect(description).toMatch(/bearer token/i);
    expect(description).toMatch(/never logged or recorded/i);
    expect(description).toMatch(/local data directory is ignored/i);
    // Honest limits.
    expect(description).toMatch(/at least 4,000 characters/i);
    expect(description).toMatch(/images, files, errors, smaller results/i);
    expect(description).toMatch(/run_code pass through unchanged/i);
    expect(description).toMatch(/nested PTC calls pass through by default/i);
    expect(description).toMatch(/ctx_search returns snippets only/i);
    expect(description).toMatch(/recover full content with ctx_get/i);
    expect(description).toMatch(/session-private/i);
    expect(description).toMatch(/latest version only/i);
    expect(description).toMatch(/cannot be deleted/i);
    expect(description).toMatch(/not after compaction/i);
    expect(description).toMatch(/estimates/i);
    expect(description).toMatch(/provider-reported usage is recorded separately/i);
    expect(description).toMatch(/remoteTimeoutMs bounds each request, not a whole tool call/i);
    expect(description).toMatch(/DSH 0\.3\.0 line/);
    // What disabling changes (local vs remote data remains).
    expect(description).toMatch(/Disabling the Tessera bundle stops capture, pointer replacement, resume notes and usage recording/i);
    expect(description).toMatch(/removes its ctx_\* tools/i);
    expect(description).toMatch(/In local mode, captured content and checkpoints remain on disk/i);
    expect(description).toMatch(/remain on disk/i);
    expect(description).toMatch(/reused if you enable the bundle again/i);
    expect(description).toMatch(/in remote mode, they remain in the configured Tessera service/i);
    expect(description).toMatch(/Disabling never deletes stored data/i);
  });

  it('contains only valid language-id locale files and no extra template locales', () => {
    const localeDir = resolve(packageRoot, 'locale');
    const names = readdirSync(localeDir).filter((name) => name.endsWith('.json'));
    expect(names).toContain('en.json');
    for (const name of names) {
      expect(name).toMatch(/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*\.json$/);
      const parsed = JSON.parse(readFileSync(resolve(localeDir, name), 'utf8')) as { meta?: Record<string, unknown> };
      expect(parsed.meta?.title).toBeTypeOf('string');
      expect(parsed.meta?.description).toBeTypeOf('string');
      expect(String(parsed.meta?.description).trim().length).toBeGreaterThan(0);
    }
  });
});

describe('detail document (docs/DETAIL.md)', () => {
  it('is a relative in-package Markdown target covered by the packed files', () => {
    const target = meta.detail ?? '';
    expect(target).not.toContain('\\');
    expect(target).not.toMatch(/^[A-Za-z][A-Za-z\d+.-]*:/);
    expect(target.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')).toBe(true);
    expect(target).toMatch(/^docs\/DETAIL\.md$/);
    expect(target).toMatch(/\.(?:md|markdown)$/i);
    const resolved = resolve(packageRoot, target);
    const rel = relative(packageRoot, resolved);
    expect(rel.startsWith(`..${sep}`)).toBe(false);
    expect(isAbsolute(rel)).toBe(false);
    expect(resolved).toBe(detailPath);
    expect(detailStat.isFile()).toBe(true);
    expect(detailStat.isSymbolicLink()).toBe(false);
    expect(detailStat.size).toBeGreaterThan(0);
    expect(detailStat.size).toBeLessThanOrEqual(1024 * 1024);
    expect(packedBy(files, target)).toBe(true);
  });

  it('is exactly one image line with meaningful alt text and no headings or prose', () => {
    const lines = detail.split(/\r?\n/);
    const nonEmpty = lines.filter((line) => line.trim() !== '');
    expect(nonEmpty).toHaveLength(1);
    const imageLine = nonEmpty[0]!;
    const match = /^!\[([^\]\n]+)\]\(([^)\s]+)\)$/.exec(imageLine.trim());
    expect(match).not.toBeNull();
    const alt = match![1]!.trim();
    const destination = match![2]!;
    expect(destination).toBe('preview.svg');
    expect(alt.length).toBeGreaterThanOrEqual(20);
    expect(alt).toMatch(/tool result|pointer|workspace store/i);
    expect(alt).not.toMatch(/^(?:image|preview|screenshot|feature image|plugin preview)$/i);
    // One image only; functionality/usage live in meta.description.
    expect(detail).not.toMatch(/^#/m);
    expect(detail).not.toMatch(/<[a-z][^>]*>/i);
    expect(detail).not.toMatch(/\b(?:install|installation|usage|configure|setup)\b/i);
    expect((detail.match(/!\[/g) ?? []).length).toBe(1);
    expect((detail.match(/\]\(/g) ?? []).length).toBe(1);
    expect(packedBy(files, 'docs/preview.svg')).toBe(true);
  });
});

describe('icon.svg (original Tessera mark)', () => {
  it('is a regular in-package 36x36 SVG under the 256 KiB icon limit', () => {
    expect(iconStat.isFile()).toBe(true);
    expect(iconStat.isSymbolicLink()).toBe(false);
    const rel = relative(packageRoot, realpathSync(iconPath));
    expect(rel.startsWith('..')).toBe(false);
    expect(isAbsolute(rel)).toBe(false);
    expect(iconStat.size).toBeGreaterThan(0);
    expect(iconStat.size).toBeLessThanOrEqual(256 * 1024);
    const rootTag = /^<svg\b[^>]*>/.exec(icon)?.[0] ?? '';
    expect(attrOf(rootTag, 'width')).toBe('36');
    expect(attrOf(rootTag, 'height')).toBe('36');
    expect(attrOf(rootTag, 'viewBox')).toBe('0 0 36 36');
    expect(packedBy(files, 'icon.svg')).toBe(true);
  });

  it('is self-contained flat geometry with no text, scripts, remote resources or tile/background', () => {
    assertSelfContainedSvg(icon);
    const rects = [...icon.matchAll(/<rect\b[^>]*>/g)].map((match) => match[0]);
    // No full-canvas tile/background: Plugin Manager draws the surrounding tile.
    for (const tag of rects) {
      expect(Number(attrOf(tag, 'width'))).toBeLessThan(36);
      expect(Number(attrOf(tag, 'height'))).toBeLessThan(36);
      expect(attrOf(tag, 'fill')).toMatch(/^#[0-9a-f]{6}$/i);
    }
    // Recognizable at row size: a compact, centered, multi-tile mark with brand colors.
    expect(rects.length).toBeGreaterThanOrEqual(3);
    const boxes = rects.map((tag) => ({
      x: Number(attrOf(tag, 'x')),
      y: Number(attrOf(tag, 'y')),
      w: Number(attrOf(tag, 'width')),
      h: Number(attrOf(tag, 'height')),
      fill: attrOf(tag, 'fill'),
    }));
    for (const box of boxes) {
      expect(box.x).toBeGreaterThanOrEqual(4);
      expect(box.y).toBeGreaterThanOrEqual(4);
      expect(box.x + box.w).toBeLessThanOrEqual(32);
      expect(box.y + box.h).toBeLessThanOrEqual(32);
      expect(box.w).toBeGreaterThanOrEqual(4);
      expect(box.h).toBeGreaterThanOrEqual(4);
    }
    const minX = Math.min(...boxes.map((box) => box.x));
    const maxX = Math.max(...boxes.map((box) => box.x + box.w));
    const minY = Math.min(...boxes.map((box) => box.y));
    const maxY = Math.max(...boxes.map((box) => box.y + box.h));
    expect(maxX - minX).toBeGreaterThanOrEqual(18);
    expect(maxX - minX).toBeLessThanOrEqual(28);
    expect(maxY - minY).toBeGreaterThanOrEqual(18);
    expect(maxY - minY).toBeLessThanOrEqual(28);
    expect(new Set(boxes.map((box) => box.fill)).size).toBeGreaterThanOrEqual(2);
    // Original artwork uses the Agentic OS Labs Tessera palette (no external assets/attribution needed).
    expect(new Set(boxes.map((box) => box.fill))).toEqual(new Set(['#238b7b', '#2f9a8a', '#5279d8']));
  });

  it('keeps every icon tile at >= 3:1 contrast on white and on the preview panel backdrop', () => {
    // Row-size icons need non-text contrast against both the light page and the light panel.
    // The previous light teal #55b8a6 measured ~2.4:1 on white; #2f9a8a is the accessible accent.
    const fills = [...new Set([...icon.matchAll(/<rect\b[^>]*>/g)].map((match) => attrOf(match[0], 'fill') ?? ''))];
    expect(fills).toEqual(expect.arrayContaining(['#238b7b', '#2f9a8a', '#5279d8']));
    for (const fill of fills) {
      expect(fill).toMatch(/^#[0-9a-f]{6}$/i);
      expect(contrastRatio(fill, '#ffffff')).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(fill, '#f3f5f9')).toBeGreaterThanOrEqual(3);
    }
    expect(contrastRatio('#2f9a8a', '#ffffff')).toBeGreaterThanOrEqual(3);
    expect(contrastRatio('#2f9a8a', '#f3f5f9')).toBeGreaterThanOrEqual(3);
    expect(icon).not.toContain('#55b8a6');
  });
});

describe('docs/preview.svg (one text-free feature example)', () => {
  it('is a regular in-package 640x300 SVG within the detail image limit', () => {
    expect(previewStat.isFile()).toBe(true);
    expect(previewStat.isSymbolicLink()).toBe(false);
    const rel = relative(packageRoot, realpathSync(previewPath));
    expect(rel.startsWith('..')).toBe(false);
    expect(isAbsolute(rel)).toBe(false);
    expect(previewStat.size).toBeGreaterThan(0);
    // Host limit is 5 MiB; the recommended budget across variants is <= 1 MiB.
    expect(previewStat.size).toBeLessThanOrEqual(1024 * 1024);
    expect(previewStat.size).toBeLessThanOrEqual(5 * 1024 * 1024);
    const rootTag = /^<svg\b[^>]*>/.exec(preview)?.[0] ?? '';
    expect(attrOf(rootTag, 'width')).toBe('640');
    expect(attrOf(rootTag, 'height')).toBe('300');
    expect(attrOf(rootTag, 'viewBox')).toBe('0 0 640 300');
    expect(packedBy(files, 'docs/preview.svg')).toBe(true);
  });

  it('is self-contained and text-free (no text/style/image/foreignObject/scripts/handlers/remote resources)', () => {
    assertSelfContainedSvg(preview);
    // It really is an illustration of geometry, not an empty or text-only shell.
    expect((preview.match(/<rect\b/g) ?? []).length).toBeGreaterThan(5);
    expect((preview.match(/<circle\b/g) ?? []).length).toBeGreaterThan(0);
    expect((preview.match(/<path\b/g) ?? []).length).toBeGreaterThan(0);
  });

  it('opaque full-canvas backdrop keeps it readable in light and dark themes; content stays ~32 units from the edges', () => {
    const rects = [...preview.matchAll(/<rect\b[^>]*>/g)].map((match) => match[0]);
    const backdrop = rects.filter((tag) => attrOf(tag, 'width') === '640' && attrOf(tag, 'height') === '300');
    expect(backdrop).toHaveLength(1);
    expect(attrOf(backdrop[0]!, 'fill')).toMatch(/^#[0-9a-f]{6}$/i);

    for (const tag of rects) {
      if (tag === backdrop[0]) continue;
      const x = Number(attrOf(tag, 'x'));
      const y = Number(attrOf(tag, 'y'));
      const width = Number(attrOf(tag, 'width'));
      const height = Number(attrOf(tag, 'height'));
      expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(width) && Number.isFinite(height)).toBe(true);
      expect(x).toBeGreaterThanOrEqual(32);
      expect(y).toBeGreaterThanOrEqual(32);
      expect(x + width).toBeLessThanOrEqual(608);
      expect(y + height).toBeLessThanOrEqual(268);
    }

    for (const match of preview.matchAll(/<circle\b[^>]*>/g)) {
      const cx = Number(attrOf(match[0], 'cx'));
      const cy = Number(attrOf(match[0], 'cy'));
      const r = Number(attrOf(match[0], 'r'));
      expect(Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r)).toBe(true);
      expect(cx - r).toBeGreaterThanOrEqual(32);
      expect(cy - r).toBeGreaterThanOrEqual(32);
      expect(cx + r).toBeLessThanOrEqual(608);
      expect(cy + r).toBeLessThanOrEqual(268);
    }

    for (const match of preview.matchAll(/<path\b[^>]*>/g)) {
      const d = attrOf(match[0], 'd');
      expect(typeof d).toBe('string');
      assertPathBounds(d!, 32, 608, 32, 268);
    }
  });
});

describe('LICENSE and release docs', () => {
  it('ships the repository MIT LICENSE byte-for-byte inside the package and packed files', () => {
    const packageLicense = readFileSync(resolve(packageRoot, 'LICENSE'), 'utf8');
    const rootLicense = readFileSync(resolve(repoRoot, 'LICENSE'), 'utf8');
    expect(packageLicense).toBe(rootLicense);
    expect(packageLicense).toContain('MIT License');
    expect(packageLicense).toContain('Copyright (c) 2026 Agentic OS Labs');
    expect(packedBy(files, 'LICENSE')).toBe(true);
    expect(packedBy(files, 'README.md')).toBe(true);
    expect(packedBy(files, 'cordis.patch.yml')).toBe(true);
    expect(packedBy(files, 'locale/en.json')).toBe(true);
  });

  it('documents the 0.1.0 release metadata, Plugin Manager/tarball install and the host-without-cwd rule', () => {
    const readme = readFileSync(resolve(packageRoot, 'README.md'), 'utf8');
    expect(readme).toMatch(/0\.1\.0/);
    expect(readme).toMatch(/Plugin Manager/);
    expect(readme).toMatch(/install_bundle/);
    expect(readme).toMatch(/pnpm pack/);
    expect(readme).toMatch(/host-without-cwd|selected non-local host/i);
    expect(readme).toMatch(/never falls back/i);
    expect(readme).toMatch(/docs\/DETAIL\.md/);
    expect(readme).toMatch(/icon\.svg/);
    // Installed-row config overrides: profile cordis.patch.yml (wholesale replace) or linked checkout row;
    // prepack needs workspace dependencies installed first.
    expect(readme).toMatch(/Changing the row configuration after install/);
    expect(readme).toMatch(/replaced wholesale, never deep-merged/i);
    expect(readme).toMatch(/profile's `cordis\.patch\.yml`/);
    expect(readme).toMatch(/packages\/dsh\/cordis\.patch\.yml/);
    expect(readme).toMatch(/clean checkout after `pnpm install`/);
    expect(readme).toMatch(/Do not hand-edit the profile's `package\.json` or\s+`cordis\.patch\.yml` to install, select or enable\/disable bundles/i);
    expect(readme).not.toMatch(/not added by this lane|Package metadata\/detail\/icon\/locale and the release version are TL-04/i);
  });
});
