// The service's one logger (structured-logging standard): JSON lines with
// level, time, msg and service; errors only through safeErr.
import pino, { type DestinationStream } from 'pino';
import { safeErr } from './safe-err.ts';

export const makeLogger = (dest?: DestinationStream) => pino({
  level: 'info',
  base: { service: 'status-page-service' },
  formatters: { level: (label) => ({ level: label }) },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: ['token', 'password', 'secret', '*.token', '*.password', 'req.headers.authorization', 'req.headers.cookie'],
    censor: '[redacted]',
  },
  serializers: { err: safeErr },
}, dest);

export const log = makeLogger();
