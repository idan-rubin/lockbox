import Fastify, {
  type FastifyBaseLogger,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import { type Clock, systemClock } from './clock.js';
import type { Config } from './config.js';
import { databaseErrorCode, errorType, isConnectionError, isQueryError } from './errors.js';

/**
 * Paths that must NEVER appear in logs. Cardholder data, secrets, and reveal tokens
 * are redacted at the logger level as a defense-in-depth control (see SECURITY.md).
 */
const SENSITIVE_KEYS = [
  'card_number',
  'card_cvv',
  'cvv',
  'pan',
  'pan_enc',
  'reveal_token',
  'reveal_token_hash',
  'client_token',
  'userId',
  'presentedUserId',
  'vaultRef',
  'metadataRef',
  'value',
];

export const REDACT_PATHS = [
  ...SENSITIVE_KEYS,
  ...SENSITIVE_KEYS.map((k) => `*.${k}`),
  'req.body',
  'req.headers["x-api-key"]',
  'req.headers["x-public-key"]',
  'req.headers["x-lockbox-session"]',
  'req.headers["x-user-id"]',
  'req.headers.authorization',
];

const STACK_FRAME = /^\s+at /;

/** The frames of an error's stack, without the lines that repeat its message. */
function stackFrames(err: unknown): string {
  if (!(err instanceof Error) || typeof err.stack !== 'string') return '';
  // A message may run over several lines, and one of them could pass for a frame, so the
  // message is cut out as a whole. A stack that no longer holds the message is dropped.
  const message = typeof err.message === 'string' ? err.message : '';
  const at = err.stack.indexOf(message);
  if (at < 0) return '';
  return err.stack
    .slice(at + message.length)
    .split('\n')
    .filter((line) => STACK_FRAME.test(line))
    .join('\n');
}

/** A thrown value that is not an error, as text. What an object holds is never printed. */
function primitiveText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return value === undefined ? 'undefined' : undefined;
}

export type SerializedError = { type: string; stack: string; message?: string; code?: string };

/**
 * What the log keeps of an error. A failed query carries its statement and bound values in
 * its message and fields, and a failed connection the host and port, so only the kind, the
 * code and where it was raised are kept of those. Every other error keeps its message.
 */
export function serializeError(err: unknown): SerializedError {
  if (isQueryError(err) || isConnectionError(err)) {
    const code = databaseErrorCode(err);
    return { type: errorType(err), ...(code ? { code } : {}), stack: stackFrames(err) };
  }
  if (err instanceof Error) {
    return { type: err.name, message: err.message, stack: err.stack ?? '' };
  }
  return { type: errorType(err), message: primitiveText(err) ?? '', stack: '' };
}

/**
 * One string for a value thrown out of a program's entry point. Printing the value itself
 * would also print its fields: for a failed query the statement and its values, for an
 * address that could not be read the address. A failed query or connection is named by its
 * kind and code alone.
 */
export function describeError(err: unknown): string {
  const failed = isQueryError(err) ? 'database' : isConnectionError(err) ? 'connection' : null;
  if (failed) {
    const code = databaseErrorCode(err);
    const first = `${errorType(err)}: ${failed} error${code ? ` ${code}` : ''}`;
    const frames = stackFrames(err);
    return frames ? `${first}\n${frames}` : first;
  }
  if (err instanceof Error) return err.stack ?? `${err.name}: ${err.message}`;
  return primitiveText(err) ?? errorType(err);
}

export function buildLoggerOptions(config: Config): FastifyServerOptions['logger'] {
  if (config.NODE_ENV === 'test') {
    return false;
  }

  return {
    level: config.LOG_LEVEL,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    serializers: {
      // Use the registered route pattern. The raw URL, host and headers are caller supplied.
      req: (req: FastifyRequest) => ({ method: req.method, url: req.routeOptions?.url }),
      // Fastify's types want a message on every serialized error. A failed query has none.
      err: serializeError as (err: unknown) => SerializedError & { message: string },
    },
    transport: config.LOG_PRETTY ? { target: 'pino-pretty' } : undefined,
  };
}

/**
 * A logger with the server's options for a program that has no server. It writes JSON lines
 * to `stream`, also when pretty printing is on: such a program's standard output carries its
 * report, so its log goes where the caller says.
 */
export function createLogger(
  config: Config,
  stream: { write: (line: string) => unknown },
): FastifyBaseLogger {
  const options = buildLoggerOptions(config);
  if (typeof options !== 'object') return Fastify({ logger: false }).log;
  const { transport: _transport, ...rest } = options;
  return Fastify({ logger: { ...rest, stream } }).log;
}

const REDIS_ERROR_INTERVAL_MS = 10_000;

/** The code of a cache client's error: the system's, else the word an error reply starts with. */
function redisErrorCode(err: unknown): string | undefined {
  const code = databaseErrorCode(err);
  if (code || !(err instanceof Error) || err.name !== 'ReplyError') return code;
  return /^[A-Z]{1,40}(?= |$)/.exec(err.message)?.[0];
}

/**
 * Logs the errors a cache client reports, as `redis_error` with the kind and code of the
 * error: its message names the host, and a refused command its arguments. A client that
 * cannot connect reports an error about every second, so one line is written in ten seconds
 * at most. The client exists before the server and its logger do: until `logTo` is called
 * the latest error is held, and it is logged then.
 */
export class RedisErrorLog {
  private logger: FastifyBaseLogger | undefined;
  private held: { err: unknown } | undefined;
  private loggedAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly clock: Clock = systemClock) {}

  /** The listener for the client's `error` event. */
  readonly record = (err: unknown): void => {
    if (!this.logger) {
      this.held = { err };
      return;
    }
    const now = this.clock().getTime();
    if (now - this.loggedAt < REDIS_ERROR_INTERVAL_MS) return;
    this.loggedAt = now;
    this.logger.warn({ errorType: errorType(err), code: redisErrorCode(err) }, 'redis_error');
  };

  logTo(logger: FastifyBaseLogger): void {
    this.logger = logger;
    const { held } = this;
    this.held = undefined;
    if (held) this.record(held.err);
  }
}
