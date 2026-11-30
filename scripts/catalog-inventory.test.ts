// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { main, parseFlags } from './catalog-inventory';

// AGE-1465 #4: the inventory CLI reads its whole argument list once and refuses what it does not know,
// instead of ignoring a misspelling or taking the first of a repeated option.
describe('catalog-inventory flags', () => {
  it('reads every known flag, as `--flag value` or `--flag=value`', () => {
    expect(
      parseFlags([
        '--out',
        '/tmp/inventory.json',
        '--timeout-ms=2000',
        '--db-timeout-ms',
        '90000',
        '--concurrency',
        '4',
        '--size-threshold=50000',
      ])
    ).toEqual({
      '--out': '/tmp/inventory.json',
      '--timeout-ms': '2000',
      '--db-timeout-ms': '90000',
      '--concurrency': '4',
      '--size-threshold': '50000',
    });
    expect(parseFlags([])).toEqual({});
  });

  it.each([
    [['--concurency', '4'], 'Unknown option: --concurency'],
    [['--concurency=4'], 'Unknown option: --concurency'],
    [['-x'], 'Unknown option: -x'],
    [['stray'], 'Unexpected argument: stray'],
    [['--out', '/tmp/a.json', 'stray'], 'Unexpected argument: stray'],
  ])('refuses %j', (argv, message) => {
    expect(() => parseFlags(argv)).toThrow(message);
  });

  it('refuses a repeated option instead of taking the first value', () => {
    expect(() => parseFlags(['--concurrency', '2', '--concurrency', '8'])).toThrow(
      'Option --concurrency was given more than once'
    );
    expect(() => parseFlags(['--out', '/tmp/a.json', '--out=/tmp/b.json'])).toThrow(
      'Option --out was given more than once'
    );
  });

  it.each([[['--out']], [['--out', '--concurrency', '4']], [['--out=']], [['--timeout-ms', '']]])(
    'refuses a flag without a value: %j',
    (argv) => {
      expect(() => parseFlags(argv)).toThrow('requires a value');
    }
  );

  it('stops main on a bad flag before the output path or the database is touched', async () => {
    const before = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      await expect(main(['--concurency', '4', '--out', '/tmp/never-written.json'])).rejects.toThrow(
        'Unknown option: --concurency'
      );
      await expect(
        main(['--out', '/tmp/never-written.json', '--db-timeout-ms', '0'])
      ).rejects.toThrow('Invalid --db-timeout-ms');
      await expect(
        main(['--out', '/tmp/never-written.json', '--db-timeout-ms', '600001'])
      ).rejects.toThrow('Invalid --db-timeout-ms: at most 600000');
    } finally {
      if (before !== undefined) process.env.DATABASE_URL = before;
    }
  });

  it('prints the usage for --help without reading the other arguments', async () => {
    await expect(main(['--help'])).resolves.toBe(0);
  });
});
