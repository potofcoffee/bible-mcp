// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer } from 'node:http';
import type { Server } from 'node:http';

export function createHealthServer(): Server {
  return createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/health') {
      response.writeHead(404);
      response.end();
      return;
    }

    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok' }));
  });
}
