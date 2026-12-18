// SPDX-License-Identifier: GPL-3.0-or-later
import { createBibleApplication } from './app.js';
import { attachGracefulShutdown, parsePort } from './server.js';

const reportError = (error: Error): void => {
  console.error(error.message);
};

void createBibleApplication({ environment: process.env, reportError })
  .then((application) => {
    application.server.once('close', () => {
      application.close();
    });
    application.server.listen(parsePort(process.env['PORT']), '0.0.0.0');
    attachGracefulShutdown(
      application.server,
      (signal, listener) => {
        process.once(signal, listener);
      },
      reportError,
    );
  })
  .catch((error: unknown) => {
    reportError(error instanceof Error ? error : new Error('Application startup failed.'));
    process.exitCode = 1;
  });
