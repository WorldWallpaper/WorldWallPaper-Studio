/**
 * H-15 lightweight structured logging (TS mirror of workbench/logfmt.py):
 * same closed field whitelist, same secret redaction. Correlation uses
 * ONLY route/conversation_id/client_request_id (+run_id when present);
 * attempt credentials and tokens never enter a log line (FINAL §4.4).
 */
export const LOG_FIELDS = [
  'ts', 'level', 'logger', 'event', 'route',
  'conversation_id', 'client_request_id', 'run_id', 'wid',
  'status', 'error_code', 'message', 'detail',
] as const;

const SECRET_VALUE_RE = /(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+|(?:api[_-]?key|secret|password|attempt[_-]?token|token)[=:]\s*\S+)/gi;

function clean(value: unknown, max = 300): string {
  return String(value ?? '').replace(SECRET_VALUE_RE, '[redacted]').slice(0, max);
}

export interface LogFields {
  route?: string;
  conversation_id?: string;
  client_request_id?: string;
  run_id?: string;
  wid?: string;
  status?: number | null;
  error_code?: string;
  message?: string;
  detail?: string;
}

/** Build one whitelisted record (extra properties cannot be smuggled:
 * only the declared fields are read). */
export function logRecord(level: string, logger: string, event: string, fields: LogFields = {}): Record<string, unknown> {
  return {
    ts: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    level: clean(level),
    logger: clean(logger),
    event: clean(event),
    route: clean(fields.route),
    conversation_id: clean(fields.conversation_id),
    client_request_id: clean(fields.client_request_id),
    run_id: clean(fields.run_id),
    wid: clean(fields.wid),
    status: typeof fields.status === 'number' ? fields.status : null,
    error_code: clean(fields.error_code),
    message: clean(fields.message),
    detail: clean(fields.detail),
  };
}

/** Emit one JSON line to stderr (stdout stays the NDJSON channel). */
export function logLine(level: 'INFO' | 'WARN' | 'ERROR', logger: string, event: string, fields: LogFields = {}): void {
  try {
    process.stderr.write(`${JSON.stringify(logRecord(level, logger, event, fields))}\n`);
  } catch {
    /* logging must never break the request path */
  }
}
