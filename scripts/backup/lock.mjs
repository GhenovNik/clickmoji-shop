// One backup at a time per backup directory, enforced by the operating system.
//
// The lock is an exclusive flock(2) on a stable file, `.backup.pictures.lock`. That file is created once
// and never renamed, replaced or removed. The kernel releases the lock when every open file
// description of it is closed: the holder's exit, including SIGKILL, closes them all.
//
// The lock is taken by a launcher, the macOS system perl (/usr/bin/perl, present on every
// supported host). It opens the lock file without following links, takes the flock without
// blocking, clears FD_CLOEXEC on that descriptor, checks the flags, and then exec()s the writer
// in the same process. The writer therefore inherits the locked descriptor and owns it for its
// whole critical section; no helper process and no control protocol sit beside it. There is
// nothing to ping: while the writer lives, the descriptor is open and the lock is held; when the
// writer dies, the kernel closes the descriptor and frees the lock.
//
// The launcher passes the descriptor number in BACKUP_LOCK_FD. The writer checks with heldLock()
// that this descriptor refers to the lock file. BACKUP_LOCK_FD is set only by the launcher.
//
// Child processes do not receive the descriptor: libuv starts them with only their stdio, so a
// docker client cannot keep the lock alive after the writer has gone (checked by a test).
//
// The barrier. Earlier versions delete copies that they do not understand (#156 goes by the names of
// the files alone) or would accept a loss of families or picture calls, so none of them may work in this directory
// again. Each takes its lock with O_RDWR on one of BARRIER_NAMES and stops when that is a directory,
// before the dump. The launcher puts a directory under each of these names. An earlier version may be working
// at that moment, so the launcher first takes the new lock, then every earlier one that is there, and
// replaces the files while it holds them all: busy means that nothing was changed. An earlier version
// that opened the file before that finds another inode under the name and stops. mkdir() does not
// replace anything: if an earlier version creates the file again after the unlink(), this start is
// refused.
import { spawn } from 'node:child_process';
import { chmodSync, closeSync, fstatSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { BARRIER_NAMES, BARRIER_README, LOCK_NAME } from './constants.mjs';
import { writePrivateText } from './storage.mjs';

const PERL = '/usr/bin/perl';

export const LOCK_FD_ENV = 'BACKUP_LOCK_FD';
// Launcher exit statuses. A writer never exits with any of them.
export const LAUNCH_BUSY = 75; // another process holds the lock
export const LAUNCH_FAILED = 70; // the lock could not be taken or the writer could not start
export const LAUNCH_BARRIER = 71; // the barrier could not be put in its place

// The launcher. Its arguments are the lock, the BARRIER_NAMES and the command. Exits LAUNCH_BUSY when
// the lock (or that of an earlier version) is held elsewhere,
// LAUNCH_BARRIER when the barrier cannot be put in its place, LAUNCH_FAILED when anything else it
// relies on cannot be verified; otherwise the exec replaces it with the writer.
const LAUNCHER = `
use strict;
use warnings;
use Errno qw(ENOENT);
use Fcntl qw(:flock O_RDWR O_CREAT O_NOFOLLOW F_GETFD F_SETFD FD_CLOEXEC);
my ($path, @command) = @ARGV;
my @barriers = splice(@command, 0, ${BARRIER_NAMES.length});
sysopen(my $fh, $path, O_RDWR | O_CREAT | O_NOFOLLOW, 0600) or exit ${LAUNCH_FAILED};
my @named = lstat($path) or exit ${LAUNCH_FAILED};
my @opened = stat($fh) or exit ${LAUNCH_FAILED};
exit ${LAUNCH_FAILED} unless $named[0] == $opened[0] && $named[1] == $opened[1];
flock($fh, LOCK_EX | LOCK_NB) or exit ${LAUNCH_BUSY};
fcntl($fh, F_SETFD, 0) or exit ${LAUNCH_FAILED};
my $flags = fcntl($fh, F_GETFD, 0);
exit ${LAUNCH_FAILED} if !defined $flags || ($flags & FD_CLOEXEC);
my (%earlier, @missing);
for my $barrier (@barriers) {
  if (my @found = lstat($barrier)) {
    next if -d _;
    exit ${LAUNCH_BARRIER} unless -f _;
    sysopen(my $file, $barrier, O_RDWR | O_NOFOLLOW) or exit ${LAUNCH_BARRIER};
    flock($file, LOCK_EX | LOCK_NB) or exit ${LAUNCH_BUSY};
    @named = lstat($barrier) or exit ${LAUNCH_BARRIER};
    @opened = stat($file) or exit ${LAUNCH_BARRIER};
    exit ${LAUNCH_BARRIER} unless $named[0] == $opened[0] && $named[1] == $opened[1];
    $earlier{$barrier} = $file;
  } else {
    exit ${LAUNCH_BARRIER} unless $! == ENOENT;
  }
  push(@missing, $barrier);
}
for my $barrier (@missing) {
  if ($earlier{$barrier}) { unlink($barrier) or exit ${LAUNCH_BARRIER}; }
  mkdir($barrier, 0700) or exit ${LAUNCH_BARRIER};
}
$ENV{'${LOCK_FD_ENV}'} = fileno($fh);
exec { $command[0] } @command or exit ${LAUNCH_FAILED};
`;

// True when a process with this pid exists (EPERM means it exists under another user).
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Starts `command` as the writer of backupDir's lock. The returned child is the writer itself
// (the launcher execs it, so the PID is the same) and holds the lock while it lives. Resolves
// its exit through `child.on('exit')`: LAUNCH_BUSY, LAUNCH_FAILED or LAUNCH_BARRIER mean it never ran.
export function launchLocked(backupDir, command, { env = process.env, stdio = 'inherit' } = {}) {
  // The lock file lives in the backup directory, which is created private, as the run would.
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  chmodSync(backupDir, 0o700);
  const childEnv = { ...env };
  delete childEnv[LOCK_FD_ENV];
  const places = [LOCK_NAME, ...BARRIER_NAMES].map((name) => path.join(backupDir, name));
  return spawn(PERL, ['-e', LAUNCHER, ...places, ...command], { env: childEnv, stdio });
}

const README = `Do not delete this directory.

It stops earlier versions of scripts/backup, which could replace checked copies by damaged ones or
by copies that lost families or picture calls. They need a file with this name for their lock, and stop when they
find a directory.
See "The barrier" in docs/ops.md.
`;

// True when the barrier is in its place: under each name a real directory with the README and nothing
// else.
export function barrierStands(backupDir) {
  return BARRIER_NAMES.every((name) => stands(path.join(backupDir, name)));
}

function stands(barrier) {
  try {
    if (!lstatSync(barrier).isDirectory()) return false;
    const names = readdirSync(barrier);
    return (
      names.length === 1 &&
      names[0] === BARRIER_README &&
      lstatSync(path.join(barrier, BARRIER_README)).isFile()
    );
  } catch {
    return false;
  }
}

// For the writer, which holds the lock: adds the README to the directories that the launcher made, and
// says whether the barrier stands. A directory with anything else in it is not touched.
export function completeBarrier(backupDir) {
  for (const name of BARRIER_NAMES) {
    const barrier = path.join(backupDir, name);
    try {
      if (lstatSync(barrier).isDirectory() && readdirSync(barrier).length === 0) {
        writePrivateText(path.join(barrier, BARRIER_README), README);
      }
    } catch {
      // barrierStands() gives the answer.
    }
  }
  return barrierStands(backupDir);
}

// The lock held by this process, or null. Null means the descriptor is missing or does not
// refer to the lock file: the caller must not write anything.
export function heldLock(backupDir, env = process.env) {
  const raw = env[LOCK_FD_ENV];
  if (!/^[0-9]+$/.test(raw ?? '')) return null;
  const fd = Number(raw);
  if (fd < 3) return null;
  try {
    const opened = fstatSync(fd);
    const named = lstatSync(path.join(backupDir, LOCK_NAME));
    if (opened.dev !== named.dev || opened.ino !== named.ino) return null;
  } catch {
    return null;
  }
  return new Lock(fd);
}

// The writer's hold on the lock. The descriptor is open for as long as the lock is held, so
// held() needs no round trip. release() closes the descriptor, which frees the kernel lock.
export class Lock {
  #fd;
  #released = false;

  constructor(fd) {
    this.#fd = fd;
  }

  held() {
    return !this.#released;
  }

  release() {
    if (this.#released) return;
    this.#released = true;
    try {
      closeSync(this.#fd);
    } catch {
      // Already closed: the kernel lock is gone either way.
    }
  }
}
