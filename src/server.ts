// SPDX-License-Identifier: GPL-3.0-or-later
import type { Server } from 'node:http';
import { createHealthServer } from './health.js';

export type ShutdownSignal = 'SIGINT' | 'SIGTERM';
export type SignalRegistrar = (signal: ShutdownSignal, listener: () => void) => void;

export function parsePort(value: string | undefined): number {
  const port = Number(value ?? '3000');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  return port;
}

export function attachGracefulShutdown(
  server: Server,
  registerSignal: SignalRegistrar,
  reportError: (error: Error) => void,
): void {
  const shutdown = (): void => {
    server.close((error) => {
      if (error !== undefined) reportError(error);
    });
  };

  registerSignal('SIGINT', shutdown);
  registerSignal('SIGTERM', shutdown);
}

export function startHealthService(
  portValue: string | undefined,
  registerSignal: SignalRegistrar,
  reportError: (error: Error) => void,
): Server {
  const server = createHealthServer();
  server.listen(parsePort(portValue), '0.0.0.0');
  attachGracefulShutdown(server, registerSignal, reportError);
  return server;
}
