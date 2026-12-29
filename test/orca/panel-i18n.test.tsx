import test from 'node:test';
import assert from 'node:assert/strict';
import {
  en,
  es,
  languageFromLocale,
  messageKeys,
  translate,
} from '../../src/i18n.ts';

test('Spanish and English have the same keys and no empty text', () => {
  const spanish = Object.keys(es).sort();
  const english = Object.keys(en).sort();
  assert.deepEqual(spanish, english);
  assert.deepEqual(spanish, messageKeys().sort());
  for (const key of messageKeys()) {
    assert.equal(typeof es[key], 'string', `es.${key}`);
    assert.equal(typeof en[key], 'string', `en.${key}`);
    assert.ok(es[key].trim().length > 0, `es.${key} is empty`);
    assert.ok(en[key].trim().length > 0, `en.${key} is empty`);
  }
});

test('Spanish stage names match the plan exactly', () => {
  assert.equal(es.stageDrafting, 'Redacción');
  assert.equal(es.stageReviewing, 'Revisando');
  assert.equal(es.stageReadyToArchive, 'Listo para archivar');
  assert.equal(es.stageImplementing, 'Implementando');
  assert.equal(es.stageApproved, 'Aprobado');
  assert.equal(es.stageToFix, 'Por corregir');
  assert.equal(es.stageToReview, 'Por revisar');
  assert.equal(es.stageToDecide, 'Por decidir');
  assert.equal(es.stageToApprove, 'Por aprobar');
});

test('only Spanish locales use Spanish; every other language uses English', () => {
  assert.equal(languageFromLocale('es'), 'es');
  assert.equal(languageFromLocale('es-ES'), 'es');
  assert.equal(languageFromLocale('ES_MX'), 'es');
  assert.equal(languageFromLocale('en-US'), 'en');
  assert.equal(languageFromLocale('fr-FR'), 'en');
  assert.equal(languageFromLocale(''), 'en');
  assert.equal(languageFromLocale(null), 'en');
  assert.equal(languageFromLocale(undefined), 'en');
});

test('translate fills placeholders and leaves unknown ones untouched', () => {
  assert.equal(
    translate('es', 'taskProgress', { completed: 1, total: 4 }),
    '1/4 tareas',
  );
  assert.equal(
    translate('en', 'pendingFindings', { count: 3 }),
    '3 pending findings',
  );
  assert.equal(
    translate('en', 'profileInherited', { phase: 'Draft' }),
    'Same as Draft',
  );
  assert.equal(translate('es', 'profileInherited', { phase: 'Redactar' }), 'Igual que Redactar');
  assert.equal(translate('es', 'taskProgress'), '{completed}/{total} tareas');
});

test('every reason code the worker can return has a translation in both languages', async () => {
  const { readFileSync } = await import('node:fs');
  const { reasonKey } = await import('../../src/views/errors.tsx');
  const read = (rel: string): string =>
    readFileSync(new URL(`../../src/${rel}`, import.meta.url), 'utf8');
  const withoutComments = (text: string): string =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const { readdirSync } = await import('node:fs');
  const srcRoot = new URL('../../src/', import.meta.url);
  const walk = (directory: URL, prefix: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const rel = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        return entry.name === 'views'
          ? []
          : walk(new URL(`${entry.name}/`, directory), `${rel}/`);
      }
      if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) return [];
      if (
        entry.name === 'i18n.ts' ||
        entry.name === 'panel.tsx' ||
        entry.name === 'panel.check.ts'
      ) {
        return [];
      }
      return [rel];
    });
  const files = walk(srcRoot, '');

  const union = (file: string, name: string): string[] => {
    const text = withoutComments(read(file));
    const match = new RegExp(`export type ${name}\\s*=([\\s\\S]*?);`).exec(text);
    if (!match) throw new Error(`${name} in ${file}`);
    const body = match[1] ?? '';
    return [...body.matchAll(/'([a-z][a-z0-9_]*)'/g)].map((item) => item[1] ?? '');
  };

  const codes = new Set<string>();
  for (const code of union('protocol.ts', 'KnownReason')) codes.add(code);
  for (const code of union('core/guards.ts', 'GuardReason')) codes.add(code);
  for (const code of union('core/snapshot.ts', 'SnapshotErrorReason')) codes.add(code);
  for (const code of union('core/round.ts', 'RoundRefusalReason')) codes.add(code);
  for (const code of union('core/drift.ts', 'DriftRefusalReason')) codes.add(code);
  for (const file of files) {
    const text = withoutComments(read(file));
    for (const match of text.matchAll(/export type \w*Reason\w*\s*=([\s\S]*?);/g)) {
      for (const item of (match[1] ?? '').matchAll(/'([a-z][a-z0-9_]*)'/g)) {
        if (item[1]) codes.add(item[1]);
      }
    }
  }

  for (const file of files) {
    const text = withoutComments(read(file));
    for (const match of text.matchAll(/reason\s*:\s*'([a-z][a-z0-9_]*)'/g)) {
      if (match[1]) codes.add(match[1]);
    }
    for (const match of text.matchAll(/failure\(\s*[^,]+,\s*'([a-z][a-z0-9_]*)'\s*\)/g)) {
      if (match[1]) codes.add(match[1]);
    }
    for (const match of text.matchAll(/failureForReason\([^)]*\?\?\s*'([a-z][a-z0-9_]*)'/g)) {
      if (match[1]) codes.add(match[1]);
    }
  }
  codes.add('not_implemented');
  codes.add('terminal_create_failed');
  codes.add('file_open_failed');

  for (const code of [...codes].sort()) {
    const key = reasonKey(code);
    assert.ok(key, `no reasonKey mapping for ${code}`);
    const spanish = (es as Record<string, string>)[key];
    const english = (en as Record<string, string>)[key];
    assert.ok(spanish && spanish.trim().length > 0, `es.${key} missing for ${code}`);
    assert.ok(english && english.trim().length > 0, `en.${key} missing for ${code}`);
  }
});
