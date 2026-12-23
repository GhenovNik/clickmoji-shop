import { join } from 'node:path';
import { DOWNLOAD_HOSTS } from './plan.mjs';

/**
 * A build address that leads nowhere (RFC 6761). The port of the server is not known before it
 * starts, and an unset address would fall back to localhost:3000, which may be somebody else's.
 */
export const NO_ORIGIN = 'http://shopper-journey.invalid';

/**
 * The environments of all children, each written out in full. Nothing is copied from the caller, so
 * no key, registry, proxy, sign-in bypass or database address of the caller can reach a child.
 */
export function createEnvironments({ run, path, browsers, npmCache, secret, guard }) {
  const base = {
    PATH: path,
    HOME: join(run, 'home'),
    TMPDIR: join(run, 'tmp'),
    LANG: 'en_US.UTF-8',
  };

  const node = ({ allow = [], download = [], databaseUrl, origin = NO_ORIGIN }) => ({
    ...base,
    NODE_OPTIONS: `--require=${guard}`,
    SHOPPER_JOURNEY_NETWORK: JSON.stringify({
      allow,
      download,
      paths: [run],
      log: join(run, 'network'),
    }),
    // Always set: prisma.config.ts and src/lib/app-url.ts have localhost fallbacks.
    DATABASE_URL: databaseUrl,
    AUTH_URL: origin,
    NEXTAUTH_URL: origin,
    NEXT_PUBLIC_APP_URL: NO_ORIGIN,
    AUTH_SECRET: secret,
    NEXTAUTH_SECRET: secret,
    AUTH_REQUIRE_EMAIL_VERIFICATION: 'false',
    NEXT_TELEMETRY_DISABLED: '1',
    CHECKPOINT_DISABLE: '1',
    PRISMA_HIDE_UPDATE_MESSAGE: '1',
    DO_NOT_TRACK: '1',
    HUSKY: '0',
    npm_config_userconfig: join(run, 'home', 'user.npmrc'),
    npm_config_globalconfig: join(run, 'home', 'global.npmrc'),
    npm_config_cache: npmCache,
    npm_config_registry: 'https://registry.npmjs.org/',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  });

  const address = (url) => new URL(url).host;

  return {
    /** tar, ffmpeg, ffprobe. */
    tool: () => ({ ...base, LC_ALL: 'C' }),
    postgres: (password) => ({
      ...base,
      LC_ALL: 'C',
      ...(password && { PGPASSWORD: password, PGCONNECT_TIMEOUT: '10' }),
    }),
    install: (databaseUrl) => node({ databaseUrl, download: DOWNLOAD_HOSTS }),
    database: (databaseUrl) => node({ databaseUrl, allow: [address(databaseUrl)] }),
    build: (databaseUrl) => ({
      ...node({ databaseUrl, allow: [address(databaseUrl)] }),
      NODE_ENV: 'production',
    }),
    server: (databaseUrl, origin) => ({
      ...node({ databaseUrl, origin, allow: [address(databaseUrl)] }),
      NODE_ENV: 'production',
    }),
    walk: (databaseUrl, origin, journey) => ({
      ...node({ databaseUrl, origin, allow: [address(databaseUrl), address(origin)] }),
      PLAYWRIGHT_BROWSERS_PATH: browsers,
      SHOPPER_JOURNEY: JSON.stringify(journey),
    }),
  };
}

/** A file Next.js, Prisma or npm would read by itself; none may be part of the tested commit. */
export function configurationFiles(names) {
  return names.filter(
    (name) => name === '.npmrc' || (/^\.env(\..+)?$/.test(name) && name !== '.env.example')
  );
}
