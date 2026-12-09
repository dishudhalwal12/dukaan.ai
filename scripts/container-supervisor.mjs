#!/usr/bin/env node
/**
 * Single-container process supervisor for Dukaan Stack:
 *   1. [BOT]   WhatsApp Baileys + Express API + SSE + AI Proxy (:5001)
 *   2. [ADMIN] Boss Admin Server (:5055, ADMIN_IN_DOCKER=1)
 *
 * Includes exponential backoff, a crash-loop circuit breaker (>4 crashes in 60s),
 * prefixed log forwarding, and graceful SIGTERM flush up to 8 seconds.
 */

import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CRASH_WINDOW_MS = 60_000;
const MAX_CRASHES_IN_WINDOW = 4;
const SHUTDOWN_TIMEOUT_MS = 8_000;

const SERVICES = [
  {
    name: 'BOT',
    command: process.execPath,
    args: ['server.js'],
    cwd: join(ROOT, 'whatsapp'),
    env: {
      // Pass through the operator's choice; default OFF. The /ops console
      // can re-pair the WhatsApp session, so the container must not
      // force-enable it (ENABLE_OPS_CONSOLE=1 in the real environment only).
      ENABLE_OPS_CONSOLE: process.env.ENABLE_OPS_CONSOLE || '0',
      PORT: process.env.PORT || '5001',
    },
  },
  {
    name: 'ADMIN',
    command: process.execPath,
    args: [join(ROOT, 'scripts', 'admin-server.mjs')],
    cwd: ROOT,
    env: {
      ADMIN_IN_DOCKER: '1',
    },
  },
];

const state = new Map();
let shuttingDown = false;
let circuitTripped = false;

function pipeLines(stream, prefix, target) {
  if (!stream) return;
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    target.write(`[${prefix}] ${line}\n`);
  });
}

function logSup(msg) {
  process.stdout.write(`[SUPERVISOR] ${msg}\n`);
}

function tripCircuitBreaker(serviceName, code, signal) {
  if (circuitTripped || shuttingDown) return;
  circuitTripped = true;
  shuttingDown = true;

  process.stderr.write(
    `\n================================================================\n` +
      `FATAL: Crash loop detected in ${serviceName} (code=${code}, signal=${signal || 'none'})\n` +
      `Exceeded ${MAX_CRASHES_IN_WINDOW} crashes within ${CRASH_WINDOW_MS / 1000}s.\n` +
      `================================================================\n`
  );

  for (const s of state.values()) {
    if (s.restartTimer) {
      clearTimeout(s.restartTimer);
      s.restartTimer = null;
    }
    if (s.child && !s.child.killed) {
      try {
        s.child.kill('SIGTERM');
      } catch {
        // Ignore already exited child
      }
    }
  }

  setTimeout(() => process.exit(1), 1500).unref();
}

function startService(spec) {
  if (shuttingDown || circuitTripped) return;

  const entry = state.get(spec.name) || {
    crashes: [],
    restartTimer: null,
    child: null,
    startedAt: 0,
  };
  state.set(spec.name, entry);

  logSup(`Starting ${spec.name}...`);
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  entry.child = child;
  entry.startedAt = Date.now();

  pipeLines(child.stdout, spec.name, process.stdout);
  pipeLines(child.stderr, spec.name, process.stderr);

  child.on('error', (err) => {
    process.stderr.write(`[${spec.name}] Failed to spawn: ${err.message}\n`);
  });

  child.on('exit', (code, signal) => {
    entry.child = null;
    if (shuttingDown || circuitTripped) return;

    const now = Date.now();
    // Reset crash history if process stayed healthy longer than the crash window.
    if (now - entry.startedAt > CRASH_WINDOW_MS) {
      entry.crashes = [];
    }

    entry.crashes = entry.crashes.filter((t) => now - t <= CRASH_WINDOW_MS);
    entry.crashes.push(now);

    if (entry.crashes.length > MAX_CRASHES_IN_WINDOW) {
      tripCircuitBreaker(spec.name, code, signal);
      return;
    }

    const backoffIdx = Math.min(entry.crashes.length - 1, 2);
    const delayMs = 1000 * Math.pow(2, backoffIdx); // 1s, 2s, 4s
    logSup(
      `${spec.name} exited unexpectedly (code=${code}, signal=${signal || 'none'}). ` +
        `Restarting in ${delayMs}ms (${entry.crashes.length}/${MAX_CRASHES_IN_WINDOW + 1} in 60s window)...`
    );

    entry.restartTimer = setTimeout(() => {
      entry.restartTimer = null;
      startService(spec);
    }, delayMs);
  });
}

function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  logSup(`Received ${sig}; gracefully stopping BOT and ADMIN (up to ${SHUTDOWN_TIMEOUT_MS / 1000}s)...`);

  const waiters = [];
  for (const entry of state.values()) {
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer);
      entry.restartTimer = null;
    }
    const child = entry.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      waiters.push(
        new Promise((resolveExit) => {
          child.once('exit', resolveExit);
          try {
            child.kill('SIGTERM');
          } catch {
            resolveExit();
          }
        })
      );
    }
  }

  const forceKillTimer = setTimeout(() => {
    logSup('Shutdown timeout reached; sending SIGKILL to remaining children.');
    for (const entry of state.values()) {
      if (entry.child && entry.child.exitCode === null) {
        try {
          entry.child.kill('SIGKILL');
        } catch {
          // Ignore kill failure
        }
      }
    }
    process.exit(0);
  }, SHUTDOWN_TIMEOUT_MS);

  Promise.all(waiters).then(() => {
    clearTimeout(forceKillTimer);
    logSup('All child services stopped cleanly.');
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

for (const spec of SERVICES) {
  startService(spec);
}
