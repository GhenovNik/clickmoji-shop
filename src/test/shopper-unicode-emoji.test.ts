// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// AGE-2088 / AGE-1979: a shopper sees our own drawings and project icons, never a Unicode emoji,
// which looks different on every device. The scan covers the source of everything a shopper can
// see and the shopper messages (RU/EN/ES). Admin pages, admin components, admin messages and API
// routes are outside it; so are tests and test fixtures.

const ROOT = join(__dirname, '..', '..');
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;

const SOURCE_DIRS = [
  'src/app',
  'src/components',
  'src/hooks',
  'src/lib',
  'src/store',
  'src/i18n/messages',
  'public',
];

const OUT_OF_SCOPE = [
  /(^|\/)admin(\/|\.json$)/, // admin pages, components, hooks and messages
  /^src\/app\/api\//, // server routes: logs and JSON, not UI
  /\.(test|spec)\.[tj]sx?$/,
  /^src\/test\//,
];

// Files a shopper never sees as text, each with its reason.
const EXCEPTIONS: Record<string, string> = {
  'src/lib/import-lines.ts':
    'The list-marker pattern recognises bullets (such as ▪) that a person pastes; it parses input and shows nothing.',
  'src/components/ui/InteractiveCart.tsx':
    'Not rendered: no page imports it (only a test mock names it); its fate waits for the operator (docs/audit-1212-inventory.md).',
};

const SCANNED = /\.(tsx?|json|html|js)$/;

function filesUnder(dir: string): string[] {
  const absolute = join(ROOT, dir);
  return readdirSync(absolute).flatMap((name) => {
    const path = join(absolute, name);
    const rel = relative(ROOT, path).split(sep).join('/');
    if (statSync(path).isDirectory()) return filesUnder(rel);
    return SCANNED.test(name) ? [rel] : [];
  });
}

function shopperFiles() {
  return SOURCE_DIRS.flatMap(filesUnder).filter(
    (file) => !OUT_OF_SCOPE.some((pattern) => pattern.test(file))
  );
}

describe('Unicode emoji visible to shoppers (AGE-2088)', () => {
  it('finds none in shopper source and messages outside the listed exceptions', () => {
    const files = shopperFiles();
    // Guard against a scan that silently reads nothing.
    expect(files).toContain('src/app/history/page.tsx');
    expect(files).toContain('src/i18n/messages/ru/lists.json');
    expect(files).toContain('src/i18n/messages/es/api.json');
    expect(files).not.toContain('src/i18n/messages/ru/admin.json');

    const found = files
      .filter((file) => !(file in EXCEPTIONS))
      .flatMap((file) =>
        readFileSync(join(ROOT, file), 'utf8')
          .split('\n')
          .flatMap((line, index) =>
            PICTOGRAPHIC.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : []
          )
      );

    expect(found).toEqual([]);
  });

  it('keeps every exception real: each listed file exists and still needs its exception', () => {
    const files = new Set(shopperFiles());
    for (const file of Object.keys(EXCEPTIONS)) {
      expect(files.has(file), file).toBe(true);
      expect(PICTOGRAPHIC.test(readFileSync(join(ROOT, file), 'utf8')), file).toBe(true);
    }
  });

  it('recognises the emoji it is meant to catch', () => {
    for (const sample of ['🛒', '⭐', '📋', '✨', '⏳', '🔍', '▶', 'ℹ️', '💡']) {
      expect(PICTOGRAPHIC.test(sample), sample).toBe(true);
    }
    for (const sample of ['✓', '✕', '×', '←', '•', '+', 'Молоко']) {
      expect(PICTOGRAPHIC.test(sample), sample).toBe(false);
    }
  });
});
