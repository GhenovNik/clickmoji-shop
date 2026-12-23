// @vitest-environment node
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { configurationFiles, createEnvironments, NO_ORIGIN } from './environment.mjs';

const guard = join(process.cwd(), 'scripts/lib/shopper-journey/network-guard.cjs');
const databaseUrl = 'postgresql://journey:secret@127.0.0.1:50001/clickmoji_journey';
const origin = 'http://127.0.0.1:50002';

describe('environments of the children', () => {
  const foreign = {
    PLAYWRIGHT_AUTH_BYPASS: '1',
    PLAYWRIGHT_AUTH_BYPASS_TOKEN: 'SENTINEL',
    DATABASE_URL: 'postgresql://SENTINEL@127.0.0.1:5432/work',
    GEMINI_API_KEY: 'SENTINEL',
    GOOGLE_GENAI_API_KEY: 'SENTINEL',
    OPENAI_API_KEY: 'SENTINEL',
    RESEND_API_KEY: 'SENTINEL',
    UPLOADTHING_TOKEN: 'SENTINEL',
    UPSTASH_REDIS_REST_URL: 'https://SENTINEL.example',
    GOOGLE_CLIENT_ID: 'SENTINEL',
    VERCEL: 'SENTINEL',
    AUTH_URL: 'https://SENTINEL.example',
    NODE_OPTIONS: '--title=SENTINEL',
    HTTPS_PROXY: 'http://SENTINEL.example',
    npm_config_registry: 'https://SENTINEL.example',
    npm_config_userconfig: '/SENTINEL/.npmrc',
    PGPASSWORD: 'SENTINEL',
  };
  const saved = { ...process.env };
  beforeEach(() => void Object.assign(process.env, foreign));
  afterEach(() => {
    for (const name of Object.keys(foreign)) delete process.env[name];
    Object.assign(process.env, saved);
  });

  const all = () => {
    const environments = createEnvironments({
      run: '/run/x',
      path: '/usr/bin:/bin',
      browsers: '/browsers',
      npmCache: '/cache',
      secret: 'own-secret',
      guard: '/run/x/guard.cjs',
    });
    return {
      tool: environments.tool(),
      postgres: environments.postgres('own'),
      install: environments.install(databaseUrl),
      database: environments.database(databaseUrl),
      build: environments.build(databaseUrl),
      server: environments.server(databaseUrl, origin),
      walk: environments.walk(databaseUrl, origin, { origin }),
    } as Record<string, Record<string, string>>;
  };

  it('contain nothing of the caller', () => {
    for (const [name, environment] of Object.entries(all())) {
      expect(JSON.stringify(environment), name).not.toContain('SENTINEL');
      expect(Object.keys(environment).join(), name).not.toMatch(
        /BYPASS|API_KEY|UPSTASH|UPLOADTHING|RESEND|GOOGLE|VERCEL|PROXY/i
      );
      expect(environment.HOME, name).toBe('/run/x/home');
      expect(environment.TMPDIR, name).toBe('/run/x/tmp');
    }
  });

  it('always name an own database and an own or an impossible origin', () => {
    const { tool: _tool, postgres: _postgres, ...node } = all();
    for (const [name, environment] of Object.entries(node)) {
      expect(environment.DATABASE_URL, name).toBe(databaseUrl);
      const own = name === 'server' || name === 'walk' ? origin : NO_ORIGIN;
      expect([environment.AUTH_URL, environment.NEXTAUTH_URL], name).toEqual([own, own]);
      expect(environment.NEXT_PUBLIC_APP_URL, name).toBe(NO_ORIGIN);
      expect(environment.npm_config_registry, name).toBe('https://registry.npmjs.org/');
      expect(environment.NODE_OPTIONS, name).toBe('--require=/run/x/guard.cjs');
      const { allow, download } = JSON.parse(environment.SHOPPER_JOURNEY_NETWORK);
      const database = name === 'install' ? [] : ['127.0.0.1:50001'];
      expect(allow, name).toEqual(name === 'walk' ? [...database, '127.0.0.1:50002'] : database);
      expect(download.length > 0, name).toBe(name === 'install');
    }
  });

  it('are not completed by local files of the tested commit', () => {
    expect(
      configurationFiles(['.env', '.env.example', '.env.production.local', '.npmrc', '.nvmrc'])
    ).toEqual(['.env', '.env.production.local', '.npmrc']);
  });
});

describe('network guard', () => {
  let run: string;
  let sentinel: ChildProcess;
  let port: number;

  // In a process of its own: a listener of the direct parent is allowed on purpose.
  beforeAll(async () => {
    sentinel = spawn(
      process.execPath,
      [
        '-e',
        `let n = 0;
         const s = require('net').createServer((c) => { n++; c.on('error', () => {}); c.end(); });
         s.listen(0, '127.0.0.1', () => console.log(s.address().port));
         process.stdin.on('data', () => console.log('count ' + n));`,
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] }
    );
    port = Number(await answer());
  });
  afterAll(() => void sentinel.kill());
  beforeEach(() => {
    run = realpathSync(mkdtempSync(join(tmpdir(), 'journey-guard-')));
    mkdirSync(join(run, 'network'));
  });
  afterEach(() => rmSync(run, { recursive: true, force: true }));

  const answer = () =>
    new Promise<string>((resolve) =>
      sentinel.stdout!.once('data', (data) => resolve(String(data).trim()))
    );
  const connections = async () => {
    const reply = answer();
    sentinel.stdin!.write('?');
    return Number((await reply).replace('count ', ''));
  };
  const environment = (policy: object) => ({
    NODE_ENV: 'test' as const,
    NODE_OPTIONS: `--require=${guard}`,
    SHOPPER_JOURNEY_NETWORK: JSON.stringify({
      allow: [],
      download: [],
      paths: [run],
      log: join(run, 'network'),
      ...policy,
    }),
  });
  const execute = (code: string, policy = {}) =>
    spawnSync(process.execPath, ['-e', code], {
      env: environment(policy),
      encoding: 'utf8',
      timeout: 20_000,
    });
  const refused = () => {
    try {
      return readFileSync(join(run, 'network/refused.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).address);
    } catch {
      return [];
    }
  };

  it.each([
    ['fetch', (at: number) => `fetch('http://127.0.0.1:${at}/').catch(() => {})`],
    [
      'http.get',
      (at: number) => `require('http').get('http://127.0.0.1:${at}/').on('error',()=>{})`,
    ],
    [
      'net with positional arguments',
      (at: number) => `require('net').connect(${at}, '127.0.0.1').on('error',()=>{})`,
    ],
    [
      'tls',
      (at: number) =>
        `require('tls').connect({ port: ${at}, host: '127.0.0.1' }).on('error',()=>{})`,
    ],
    [
      'a grandchild',
      (at: number) =>
        `require('child_process').spawnSync(process.execPath, ['-e', "fetch('http://127.0.0.1:${at}/').catch(() => {})"])`,
    ],
    [
      'a worker thread',
      (at: number) =>
        `new (require('worker_threads').Worker)("fetch('http://127.0.0.1:${at}/').catch(() => {})", { eval: true })`,
    ],
  ])('refuses and records a foreign loopback server: %s, error swallowed', async (_, code) => {
    const before = await connections();
    expect(execute(code(port)).status).toBe(0);
    expect(refused()).toEqual([`127.0.0.1:${port}`]);
    expect(await connections()).toBe(before);
  });

  it('refuses a name, a datagram and a socket file outside the run', () => {
    execute(`require('net').connect(5432, 'localhost').on('error', () => {})`);
    execute(`require('net').connect('/tmp/.s.PGSQL.5432').on('error', () => {})`);
    execute(`try { require('dgram').createSocket('udp4').send('x', 53, '127.0.0.1') } catch {}`);
    expect(refused()).toEqual(['localhost:5432', '/tmp/.s.PGSQL.5432', 'udp 127.0.0.1:53']);
  });

  describe('socket files', () => {
    let outside: string;
    let listener: Server;
    let accepted: number;
    const listen = (server: Server, path: string) =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, resolve);
      });
    // Asynchronous: the listener lives in this process and has to be able to accept.
    const executeHere = (code: string, policy = {}) =>
      new Promise<string>((resolve) => {
        const child = spawn(process.execPath, ['-e', code], {
          cwd: run,
          env: environment(policy),
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 20_000,
        });
        let text = '';
        child.stdout.on('data', (data) => (text += data));
        child.once('close', () => resolve(text.trim()));
      });
    const connectTo = (options: unknown) =>
      `require('net').connect(${JSON.stringify(options)})
         .on('connect', function () { console.log('in'); this.destroy(); })
         .on('error', () => console.log('refused'))`;

    beforeEach(async () => {
      // A socket path has a limit of about 100 characters, and TMPDIR may be long.
      outside = realpathSync(mkdtempSync('/tmp/jg-'));
      rmSync(run, { recursive: true, force: true });
      run = realpathSync(mkdtempSync('/tmp/jr-'));
      mkdirSync(join(run, 'network'));
      accepted = 0;
      listener = createServer((socket) => {
        accepted++;
        socket.on('error', () => {});
        socket.end();
      });
      await listen(listener, join(outside, 's'));
    });
    afterEach(() => {
      listener.close();
      rmSync(outside, { recursive: true, force: true });
    });

    it.each([
      ['a link to the socket', () => symlinkSync(join(outside, 's'), join(run, 'l')), 'l'],
      ['a link to its directory', () => symlinkSync(outside, join(run, 'd')), 'd/s'],
      [
        'a chain of links',
        () => {
          symlinkSync(join(outside, 's'), join(run, 'one'));
          symlinkSync('one', join(run, 'two'));
        },
        'two',
      ],
    ])('refuses and records %s that leads outside the run', async (_, link, name) => {
      link();
      const path = join(run, name);
      expect(await executeHere(connectTo({ path }))).toBe('refused');
      expect(refused()).toEqual([path]);
      // The same place given relative to the working directory.
      expect(await executeHere(connectTo({ path: name }))).toBe('refused');
      expect(refused()).toEqual([path, name]);
      expect(accepted).toBe(0);
    });

    it('refuses and records a location that cannot be resolved', async () => {
      const absent = join(run, 'absent');
      const dangling = join(run, 'dangling');
      const circle = join(run, 'circle');
      const below = join(run, 'file/s');
      symlinkSync(join(outside, 'nowhere'), dangling);
      symlinkSync('circle', circle);
      writeFileSync(join(run, 'file'), '');
      for (const path of [absent, dangling, circle, below])
        expect(await executeHere(connectTo({ path })), path).toBe('refused');
      expect(refused()).toEqual([absent, dangling, circle, below]);
    });

    it('is not misled by a permitted port beside the path, as http sends it', async () => {
      const path = join(outside, 's');
      const allow = ['127.0.0.1:50001', 'localhost:80'];
      const options = { path, host: '127.0.0.1', port: 50001 };
      expect(await executeHere(connectTo(options), { allow })).toBe('refused');
      await executeHere(
        `require('http').get({ socketPath: ${JSON.stringify(path)} }).on('error', () => {})`,
        { allow }
      );
      expect(refused()).toEqual([path, path]);
      expect(accepted).toBe(0);
    });

    it('lets an ordinary socket inside the run through, also behind a link inside it', async () => {
      const own = createServer((socket) => socket.end());
      await listen(own, join(run, 'own'));
      symlinkSync('own', join(run, 'alias'));
      try {
        for (const name of ['own', 'alias'])
          expect(await executeHere(connectTo({ path: join(run, name) })), name).toBe('in');
        expect(refused()).toEqual([]);
      } finally {
        own.close();
      }
    });
  });

  it('lets the own address through', async () => {
    const before = await connections();
    const result = execute(
      `require('net').connect(${port}, '127.0.0.1').on('connect', () => console.log('in'))`,
      { allow: [`127.0.0.1:${port}`] }
    );
    expect(result.stdout.trim()).toBe('in');
    expect(refused()).toEqual([]);
    expect(await connections()).toBe(before + 1);
  });

  it('lets a worker reach the process that started it, as Turbopack needs', async () => {
    const server = createServer((socket) => socket.end('hello'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const own = (server.address() as AddressInfo).port;
    try {
      const child = spawn(
        process.execPath,
        ['-e', `require('net').connect(${own}, '127.0.0.1').pipe(process.stdout)`],
        { env: environment({}), stdio: ['ignore', 'pipe', 'ignore'] }
      );
      let text = '';
      child.stdout.on('data', (data) => (text += data));
      await new Promise((resolve) => child.once('close', resolve));
      expect(text).toBe('hello');
      expect(refused()).toEqual([]);
    } finally {
      server.close();
    }
  });

  it('does not start a process whose policy is unknown', () => {
    const result = spawnSync(process.execPath, ['-e', 'console.log("ran")'], {
      env: { NODE_ENV: 'test', NODE_OPTIONS: `--require=${guard}` },
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
  });
});
