'use strict';
// Loaded with NODE_OPTIONS=--require into every Node process of a run, npm and its lifecycle
// scripts included. A connection to anything but the addresses of the run is refused and written
// down, and the command turns the run red. A library that swallows the error cannot hide it.
const { execFileSync } = require('node:child_process');
const { appendFileSync, readdirSync, readFileSync, readlinkSync } = require('node:fs');
const { Socket } = require('node:net');
const dgram = require('node:dgram');
const { join, resolve, sep } = require('node:path');

const policy = JSON.parse(process.env.SHOPPER_JOURNEY_NETWORK ?? 'null');
if (!policy) throw new Error('SHOPPER_JOURNEY_NETWORK is not set: the network policy is unknown');

const write = (file, entry) =>
  appendFileSync(join(policy.log, file), `${JSON.stringify({ pid: process.pid, ...entry })}\n`);
write('loaded.jsonl', { argv: process.argv.slice(1, 3) });

/** `connect` takes (options), (port, host), (path), or the array net.connect() has normalized. */
function target(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === 'object') {
    if (first.path && first.port === undefined) return { path: String(first.path) };
    return { host: String(first.host || 'localhost').toLowerCase(), port: Number(first.port) };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { path: first };
  return {
    host: (typeof args[1] === 'string' && args[1] ? args[1] : 'localhost').toLowerCase(),
    port: Number(first),
  };
}

function permitted({ path, host, port }) {
  if (path !== undefined) {
    const full = resolve(path);
    return policy.paths.some((directory) => full.startsWith(directory + sep));
  }
  const address = `${host}:${port}`;
  if (policy.allow.includes(address)) return true;
  if (policy.download.includes(address)) {
    write('downloads.jsonl', { address });
    return true;
  }
  return host === '127.0.0.1' && parentListensOn(port);
}

/**
 * Turbopack talks to its Node workers over loopback: the worker connects to the process that
 * started it. Only that is allowed, by asking the system who owns the listener; any other loopback
 * port may belong to somebody else.
 */
function parentListensOn(port) {
  if (!Number.isInteger(port)) return false;
  try {
    if (process.platform !== 'linux') {
      const pid = execFileSync(
        '/usr/sbin/lsof',
        ['-nP', '-a', '-p', String(process.ppid), `-iTCP:${port}`, '-sTCP:LISTEN', '-t'],
        { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      return pid.trim() === String(process.ppid);
    }
    const LISTEN = '0A';
    const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
    const sockets = readFileSync('/proc/net/tcp', 'utf8')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((field) => field[1]?.endsWith(`:${hexPort}`) && field[3] === LISTEN)
      .map((field) => `socket:[${field[9]}]`);
    const directory = `/proc/${process.ppid}/fd`;
    return readdirSync(directory).some((name) => {
      try {
        return sockets.includes(readlinkSync(join(directory, name)));
      } catch {
        return false; // Closed meanwhile.
      }
    });
  } catch {
    return false;
  }
}

function refuse(place) {
  const address = place.path ?? `${place.host}:${place.port}`;
  write('refused.jsonl', { address, by: process.argv.slice(1, 3).join(' ') });
  return Object.assign(new Error(`The shopper journey refuses a connection to ${address}`), {
    code: 'ECONNREFUSED',
  });
}

const connect = Socket.prototype.connect;
Socket.prototype.connect = function guardedConnect(...args) {
  const place = target(args);
  if (permitted(place)) return connect.apply(this, args);
  const error = refuse(place);
  process.nextTick(() => this.destroy(error));
  return this;
};

for (const method of ['send', 'connect']) {
  dgram.Socket.prototype[method] = function guardedDatagram(...args) {
    const port = args.find((value, index) => index > 0 && typeof value === 'number') ?? args[0];
    const host = args.findLast((value) => typeof value === 'string') ?? 'localhost';
    throw refuse({ host: `udp ${host}`, port });
  };
}
