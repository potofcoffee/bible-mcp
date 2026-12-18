// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { createHealthServer } from '../src/health.js';
import { attachGracefulShutdown, parsePort, startHealthService } from '../src/server.js';

const openServers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        }),
    ),
  );
});

async function getServerUrl(server: Server): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected the health server to listen on a TCP port');
  }
  return `http://127.0.0.1:${address.port.toString()}`;
}

async function getAvailablePort(): Promise<number> {
  const probe = createHealthServer();
  const url = await getServerUrl(probe);
  await new Promise<void>((resolve, reject) => {
    probe.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
  return Number(new URL(url).port);
}

describe('health endpoint', () => {
  it('returns only an unprotected readiness status', async () => {
    const server = createHealthServer();
    openServers.push(server);
    const response = await fetch(`${await getServerUrl(server)}/health`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('rejects other paths and methods', async () => {
    const server = createHealthServer();
    openServers.push(server);
    const baseUrl = await getServerUrl(server);
    const pathResponse = await fetch(`${baseUrl}/private`);
    const methodResponse = await fetch(`${baseUrl}/health`, { method: 'POST' });

    expect(pathResponse.status).toBe(404);
    expect(methodResponse.status).toBe(404);
  });

  it('parses the default and explicit ports and rejects invalid ports', () => {
    expect(parsePort(undefined)).toBe(3000);
    expect(parsePort('8081')).toBe(8081);
    expect(() => parsePort('0')).toThrow('PORT must be an integer between 1 and 65535');
    expect(() => parsePort('3000x')).toThrow('PORT must be an integer between 1 and 65535');
  });

  it('closes the listening server on a registered shutdown signal', async () => {
    const handlers = new Map<string, () => void>();
    const port = await getAvailablePort();
    const server = startHealthService(
      String(port),
      (signal, handler) => handlers.set(signal, handler),
      () => {
        throw new Error('unexpected shutdown error');
      },
    );
    openServers.push(server);
    await new Promise<void>((resolve) => server.once('listening', resolve));

    await new Promise<void>((resolve) => {
      server.once('close', resolve);
      handlers.get('SIGTERM')?.();
    });
    openServers.splice(openServers.indexOf(server), 1);
  });

  it('reports an error when shutdown is requested before the server listens', async () => {
    const server = createHealthServer();
    const errors: Error[] = [];
    let shutdown: (() => void) | undefined;
    attachGracefulShutdown(
      server,
      (_signal, handler) => (shutdown = handler),
      (error) => {
        errors.push(error);
      },
    );

    shutdown?.();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(errors).toHaveLength(1);
  });
});
