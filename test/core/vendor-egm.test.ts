import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const EGM_DIR = path.join(ROOT, 'vendor', 'egm');
const COMMIT = 'b3f67f34b64fa86fee6fb5998915a2f1fb5cb496';

const EXPECTED_FILES = [
  'LICENSE',
  'NOTICE',
  'agents/bootstrap_orchestrator.md',
  'agents/codebase_details.md',
  'agents/comprehension.md',
  'agents/design_critic.md',
  'agents/implementation_readiness.md',
  'agents/inventive_catalyst.md',
  'agents/structural.md',
  'agents/style.md',
  'agents/synthesizer.md',
  'agents/zoom_out.md',
  'docs/claude.md',
  'docs/codex.md',
  'docs/harnesses.md',
  'resources/document_standards/feature-spec-standard.md',
  'resources/document_standards/heilmeier-standard.md',
  'resources/document_standards/implementation-readiness-standard.md',
  'resources/document_standards/re-implementation-standard.md',
  'resources/document_standards/zoom-out-standard.md',
  'resources/execution_instructions.md',
  'resources/formats/classic.md',
  'resources/formats/openspec.md',
  'resources/formats/resolver.md',
  'skills/egm-draft/SKILL.md',
  'skills/egm-draft/assets/icon.svg',
  'skills/egm-draft/references/design_doc.md'
];

// D2 does not follow links in these three harness guides.
const LINK_EXCEPTION_DOCS = new Set(['docs/harnesses.md', 'docs/codex.md', 'docs/claude.md']);

function listFiles(directory: string): string[] {
  const result: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        result.push(path.relative(EGM_DIR, fullPath).split(path.sep).join('/'));
      }
    }
  };
  walk(directory);
  return result.sort();
}

const files = listFiles(EGM_DIR);
const markdownFiles = files.filter((file) => file.endsWith('.md'));
const read = (relativePath: string) => readFileSync(path.join(EGM_DIR, relativePath), 'utf8');

test('vendor/egm contains exactly the D2 files plus NOTICE', () => {
  assert.deepEqual(files, [...EXPECTED_FILES].sort());
});

test('NOTICE records origin, commit, modified files and the drift prompt source', () => {
  const notice = read('NOTICE');
  assert.match(notice, /https:\/\/github\.com\/google\/elephant-goldfish-model/);
  assert.ok(notice.includes(COMMIT));

  const modifiedSection = notice.split('Modified files:')[1]?.split('\n\n')[0] ?? '';
  const modified = [...modifiedSection.matchAll(/^- (.+)$/gm)].map((match) => match[1]!);
  assert.ok(modified.length > 0, 'NOTICE must list modified files');
  for (const file of modified) {
    assert.ok(files.includes(file), `NOTICE modified file is not vendored: ${file}`);
  }
  assert.match(notice, /prompts\/drift\.md is adapted from skills\/egm-drift-report\/SKILL\.md/);

  const script = readFileSync(path.join(ROOT, 'scripts', 'vendor-egm.mjs'), 'utf8');
  assert.ok(
    script.includes(
      'prompts/drift.md is adapted from skills/egm-drift-report/SKILL.md at the same commit.',
    ),
    'vendor-egm.mjs must add the drift prompt attribution to NOTICE',
  );
});

test('no OpenSpec version upper bound, 1.x install hint or unsupported 2.x rejection remains', () => {
  for (const file of files) {
    if (file === 'LICENSE') continue;
    const text = read(file);
    assert.doesNotMatch(text, /@fission-ai\/openspec@\^1\./, `${file}: 1.x install hint`);
    assert.doesNotMatch(text, /\^1\.\d+\.\d+/, `${file}: 1.x pin`);
    assert.doesNotMatch(text, /\b1\.2\.0\b/, `${file}: old 1.2.0 reference`);
    assert.doesNotMatch(text, /<\s*(?:2|3)\.0\.0\b/, `${file}: version upper bound`);
    assert.doesNotMatch(text, /<\s*\(\s*(?:2|3)\s*,/, `${file}: tuple upper bound`);
    assert.doesNotMatch(text, /2\.x[^\n]*(?:not yet supported|not supported|is not supported)/i, `${file}: rejects 2.x`);
    assert.doesNotMatch(text, /1\.x only/i, `${file}: 1.x only claim`);
  }
  const format = read('resources/formats/openspec.md');
  assert.ok(format.includes('>= 2.0.0'));
  assert.ok(format.includes('@fission-ai/openspec@^2.5.0'));
  assert.doesNotMatch(format, /<(?:=)?\s*(?:2|3)\.\d+\.\d+/);
});

test('egm-draft and the OpenSpec format module no longer hand off to egm-review', () => {
  const draft = read('skills/egm-draft/SKILL.md');
  const format = read('resources/formats/openspec.md');

  for (const [name, text] of [
    ['skills/egm-draft/SKILL.md', draft],
    ['resources/formats/openspec.md', format]
  ] as const) {
    assert.doesNotMatch(text, /handoff\s+to\s+`egm-review`/i, `${name}: handoff to egm-review`);
    assert.doesNotMatch(text, /\/egm:egm-review\b/, `${name}: egm-review command form`);
    assert.match(
      text,
      /review\s+is\s+launched\s+from\s+the\s+Orca\s+panel/i,
      `${name}: Orca panel review note`
    );
  }
});

test('OpenSpec guidance covers skip_specs, presets/store/preset and root.source guards', () => {
  const format = read('resources/formats/openspec.md');
  assert.ok(format.includes('skip_specs: true'));
  assert.match(format, /`presets` or `store`/);
  assert.match(format, /change\s+`preset`/i);
  assert.match(format, /root\.source/);
  assert.match(format, /"nearest"` or `"implicit"|`nearest` or `implicit`/);
});

test('no CLAUDE_PLUGIN_ROOT references remain in the vendored tree', () => {
  for (const file of files) {
    if (file === 'LICENSE') continue;
    assert.ok(!read(file).includes('CLAUDE_PLUGIN_ROOT'), `${file}: CLAUDE_PLUGIN_ROOT`);
  }
});

test('Markdown links and backticked EGM file paths resolve except D2 link exception', () => {
  const unresolved: string[] = [];
  for (const file of markdownFiles) {
    const fullPath = path.join(EGM_DIR, file);
    const text = read(file);

    if (!LINK_EXCEPTION_DOCS.has(file)) {
      const linkPattern = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
      for (const match of text.matchAll(linkPattern)) {
        const target = match[1]!;
        if (/^(?:https?:|mailto:|#)/.test(target)) continue;
        if (target.startsWith('/')) continue;
        const cleanTarget = target.split('#')[0];
        if (!cleanTarget) continue;
        const resolved = path.resolve(path.dirname(fullPath), cleanTarget);
        if (!existsSync(resolved)) unresolved.push(`${file}: link ${target}`);
      }
    }

    const backtickPattern = /`([^`\n]+)`/g;
    for (const match of text.matchAll(backtickPattern)) {
      for (const token of match[1]!.split(/\s+/)) {
        const candidate = token.replace(/[.,;:)]+$/, '');
        if (!/^(?:agents\/|resources\/|skills\/|docs\/|vendor\/egm\/|LICENSE$)/.test(candidate)) continue;
        if (/[<>{}*~]/.test(candidate)) continue;
        if (candidate.endsWith('/')) continue;
        if (candidate === 'docs/designs' || candidate.startsWith('docs/designs/')) continue;
        if (LINK_EXCEPTION_DOCS.has(file)) continue;
        const relative = candidate.startsWith('vendor/egm/')
          ? candidate.slice('vendor/egm/'.length)
          : candidate;
        const resolved = path.join(EGM_DIR, relative);
        if (!existsSync(resolved)) unresolved.push(`${file}: path ${candidate}`);
      }
    }
  }
  assert.deepEqual(unresolved, []);
});
