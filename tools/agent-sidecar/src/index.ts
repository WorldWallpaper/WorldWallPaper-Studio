/**
 * WorldWallpaper Pi sidecar — loopback HTTP server.
 *
 * Endpoints:
 * - GET  /agent/health  -> { ok, pi_version, model?, error?, token_hint?, instance_id? }
 *   token_hint is the last 6 chars of the configured studio token (never the
 *   full secret): the Python gateway uses it to detect a stale sidecar
 *   left behind by a previous studio run (its token no longer matches).
 *   instance_id (M1.5, FINAL §3-D9) is WWP_AGENT_INSTANCE_ID when the
 *   gateway supplies it (data-dir hash + token tail): a present-but-mismatched
 *   id means a foreign instance's sidecar is squatting on this port and the
 *   gateway treats it as an orphan. Old fields keep their exact shape.
 * - POST /agent/prompt  -> NDJSON stream (see below) or JSON when
 *   `Accept: application/json` / `?format=json`.
 *   Request:  { conversation_id, message, workspace_id?, current_work_id?,
 *               skill_refs?, attachments? }
 *   NDJSON lines (normalized events, one JSON object per line):
 *     {"type":"message.delta","conversation_id":...,"delta":"..."}
 *     {"type":"tool.started","conversation_id":...,"name":...,"args":{...}}
 *     {"type":"tool.completed","conversation_id":...,"name":...,"ok":bool,"error_code"?:"..."}
 *     {"type":"approval.requested","conversation_id":...,"tool":...,"error":{...}}
 *     {"type":"question.requested","conversation_id":...,"question_request":{...}} (choice card, design §1.4)
 *     {"type":"turn.failed","conversation_id":...,"error_code":...,"message":...}
 *     {"type":"turn.cancelled","conversation_id":...}
 *     {"type":"done","conversation_id":...,"reply":...,"tool_calls":[...],"pending_interaction"?...,"question_request"?...}
 *   The terminal `done` line carries the same shape as the JSON response
 *   { reply, tool_calls, pending_interaction?, question_request?, error? }; the Gateway may
 *   also just wait for stream end. Long-running domain tools return job
 *   handles from Python immediately, so a turn never blocks on them.
 * - POST /agent/cancel  { conversation_id } -> { ok, cancelled }
 *
 * Configuration (env):
 * - WWP_AGENT_SIDECAR_PORT  listen port (default 4319). Binds 127.0.0.1 only.
 * - WWP_AGENT_INSTANCE_ID   optional M1.5 handshake id echoed on /agent/health.
 * - WWP_AGENT_MODEL         "provider/model-id" (e.g. anthropic/claude-sonnet-4-5);
 *                           unset = Pi default resolution.
 * - WWP_AGENT_FAKE_MODEL=1  faux provider for local smoke tests (no real model).
 * - WWP_STUDIO_BASE_URL     Python studio base (default http://127.0.0.1:8787).
 * - WWP_STUDIO_TOKEN        optional shared secret forwarded as _studio_token.
 * - WWP_AGENT_CWD           cwd handed to Pi sessions (default process.cwd()).
 *
 * The Python Gateway (tools/workbench) is the caller in production; this
 * server uses node:http; outgoing requests honor proxy settings via undici.
 */
import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionManagerRegistry, type NormalizedEvent, type SidecarConfig } from './session.js';
import { logLine } from './log.js';

export const DEFAULT_PORT = 4319;
export const DEFAULT_STUDIO_BASE_URL = 'http://127.0.0.1:8787';

function piVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // dist/index.js -> ../node_modules/@earendil-works/pi-coding-agent/package.json
    const pkg = JSON.parse(
      readFileSync(join(here, '..', 'node_modules', '@earendil-works', 'pi-coding-agent', 'package.json'), 'utf8'),
    ) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): SidecarConfig & { port: number; instanceId?: string } {
  const portRaw = Number.parseInt(env.WWP_AGENT_SIDECAR_PORT ?? '', 10);
  const fake = env.WWP_AGENT_FAKE_MODEL === '1' || env.WWP_AGENT_FAKE_MODEL === 'true';
  return {
    port: Number.isFinite(portRaw) && portRaw > 0 ? portRaw : DEFAULT_PORT,
    studioBaseUrl: (env.WWP_STUDIO_BASE_URL ?? DEFAULT_STUDIO_BASE_URL).replace(/\/+$/, ''),
    ...(env.WWP_STUDIO_TOKEN ? { studioToken: env.WWP_STUDIO_TOKEN } : {}),
    ...(env.WWP_AGENT_MODEL ? { modelRef: env.WWP_AGENT_MODEL } : {}),
    ...(fake ? { fakeModel: true } : {}),
    ...(env.WWP_AGENT_CWD ? { cwd: env.WWP_AGENT_CWD } : {}),
    // H-04: durable Pi-session snapshot dir (dispose flush-before-release).
    ...(env.WWP_AGENT_STATE_DIR ? { stateDir: env.WWP_AGENT_STATE_DIR } : {}),
    ...(env.WWP_AGENT_INSTANCE_ID ? { instanceId: env.WWP_AGENT_INSTANCE_ID } : {}),
  };
}

/** D-M5: request body cap (mirrors Python MAX_REQUEST 24MB, margin). */
const MAX_BODY_BYTES = 24 * 1024 * 1024;

export class BadRequestError extends Error {}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BadRequestError('请求体超出大小上限（24MB）');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new BadRequestError('请求体不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestError('请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** Matches SessionManagerRegistry.health()'s shape (kept local to avoid a structural import cycle). */
interface RegistryHealth {
  ok: boolean;
  model?: string;
  error?: string;
  conversations?: string[];
}

/** H5: loopback + same-origin guard for state-changing routes. */
function sidecarRequestAllowed(req: IncomingMessage, studioToken?: string): boolean {
  const host = (req.headers.host ?? '').split(':')[0];
  if (host && !['127.0.0.1', 'localhost', '::1'].includes(host)) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const o = new URL(origin);
      if (!['127.0.0.1', 'localhost', '::1'].includes(o.hostname)) return false;
    } catch {
      return false;
    }
  }
  // Token-derived fixed header (aligned with WWP_STUDIO_TOKEN): when a token
  // is configured, prompt/cancel must carry it. No user-manual key needed —
  // the Python gateway already sends it.
  if (studioToken) {
    const presented = req.headers['x-wwp-sidecar-token'];
    if (presented !== studioToken) return false;
  }
  return true;
}

export function createSidecarServer(
  registry: SessionManagerRegistry & { health(): Promise<RegistryHealth> },
  version = piVersion(),
  studioToken?: string,
  instanceId?: string,
) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    try {
      if (req.method === 'POST' && (url.pathname === '/agent/prompt' || url.pathname === '/agent/cancel') && !sidecarRequestAllowed(req, studioToken)) {
        sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: '来源校验未通过（本机工作台之外的请求被拒绝）。' } });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/agent/health') {
        const h = await registry.health();
        sendJson(res, 200, {
          ok: h.ok,
          pi_version: version,
          ...(h.model ? { model: h.model } : {}),
          ...(h.error ? { error: h.error } : {}),
          // H-04 additive: live conversation ids so the gateway replays
          // history only when no live session exists (restart/eviction).
          ...(Array.isArray(h.conversations) ? { conversations: h.conversations } : {}),
          // Last-6 hint lets the gateway spot a stale orphan sidecar from a
          // previous studio run (rotated request token) without leaking it.
          ...(studioToken ? { token_hint: studioToken.slice(-6) } : {}),
          // M1.5 additive handshake id (data-dir hash + token tail supplied
          // by the gateway via env); absent on legacy launches, old fields
          // above keep their exact shape so older gateways/frontends are
          // unaffected.
          ...(instanceId ? { instance_id: instanceId } : {}),
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/agent/cancel') {
        const body = await readJsonBody(req);
        const conversationId = str(body.conversation_id);
        if (!conversationId) {
          sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: '缺少 conversation_id' } });
          return;
        }
        const cancelled = await registry.cancel(conversationId);
        sendJson(res, 200, { ok: true, cancelled });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/agent/prompt') {
        const body = await readJsonBody(req);
        const conversationId = str(body.conversation_id);
        const message = str(body.message);
        if (!conversationId || message === undefined) {
          sendJson(res, 400, {
            ok: false,
            error: { code: 'BAD_REQUEST', message: '需要 { conversation_id, message }' },
          });
          return;
        }
        const hints = {
          // §4.4: trusted attempt metadata rides the authenticated prompt
          // channel only (X-WWP-Sidecar-Token gated above); carried on
          // hints, never rendered to the model.
          ...((str(body._run_id) || str(body._attempt_id) || str(body._attempt_token))
            ? {
                attempt: {
                  ...(str(body._run_id) ? { runId: str(body._run_id) } : {}),
                  ...(str(body._attempt_id) ? { attemptId: str(body._attempt_id) } : {}),
                  ...(str(body._attempt_token) ? { attemptToken: str(body._attempt_token) } : {}),
                },
              }
            : {}),
          ...(str(body.workspace_id) ? { workspace_id: str(body.workspace_id) } : {}),
          ...(str(body.current_work_id) ? { current_work_id: str(body.current_work_id) } : {}),
          ...(Array.isArray(body.skill_refs) ? { skill_refs: body.skill_refs.filter((s): s is string => typeof s === 'string') } : {}),
          ...(Array.isArray(body.attachments) ? { attachments: body.attachments } : {}),
          // H-05: gateway-supplied one-line skill catalog -> hints.skills
          // (buildTurnContext injects it; baked system prompt untouched).
          ...(Array.isArray(body.skills)
            ? {
                skills: body.skills
                  .filter(
                    (s: unknown): s is { name: string; description: string; path?: string } =>
                      !!s && typeof s === 'object' && typeof (s as { name?: unknown }).name === 'string' &&
                      typeof (s as { description?: unknown }).description === 'string',
                  )
                  .map((s) => ({ name: s.name, description: s.description, ...(typeof s.path === 'string' ? { path: s.path } : {}) })),
              }
            : {}),
          // H-04: gateway replay (paired plain-text history + successful
          // load_skill names). Validated here; consumed ONLY on fresh
          // entry creation in session.ts (appendMessage path).
          ...((body.replay && typeof body.replay === 'object' && Array.isArray((body.replay as { messages?: unknown }).messages))
            ? {
                replay: {
                  messages: ((body.replay as { messages: unknown[] }).messages)
                    .filter((m): m is { role: 'user' | 'assistant'; content: string } =>
                      !!m && typeof m === 'object' &&
                      ((m as { role?: unknown }).role === 'user' || (m as { role?: unknown }).role === 'assistant') &&
                      typeof (m as { content?: unknown }).content === 'string')
                    .map((m) => ({ role: m.role, content: (m.content as string).slice(0, 8000) }))
                    .filter((m) => m.content)
                    .slice(-240),
                  loaded_skill_names: Array.isArray((body.replay as { loaded_skill_names?: unknown }).loaded_skill_names)
                    ? ([...new Set((body.replay as { loaded_skill_names: unknown[] }).loaded_skill_names.filter((s): s is string => typeof s === 'string' && !!s.trim()))].slice(0, 16))
                    : [],
                },
              }
            : {}),
        };
        const wantJson =
          url.searchParams.get('format') === 'json' ||
          (req.headers.accept ?? '').includes('application/json') &&
            !(req.headers.accept ?? '').includes('application/x-ndjson');

        if (wantJson) {
          const result = await registry.prompt(conversationId, message, hints, () => {});
          sendJson(res, 200, result);
          return;
        }

        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        // D-H5/D-M4: abort the turn when the client disconnects; check
        // destroyed/writableEnded before every write and honour backpressure.
        let clientGone = false;
        req.on('close', () => {
          if (!res.writableEnded) {
            clientGone = true;
            registry.cancel(conversationId).catch(() => {});
          }
        });
        const writeLine = (obj: unknown) => {
          if (clientGone || res.destroyed || res.writableEnded) return;
          const ok = res.write(`${JSON.stringify(obj)}\n`);
          if (!ok) res.once('drain', () => {});
        };
        const onEvent = (e: NormalizedEvent) => writeLine(e);
        const result = await registry.prompt(conversationId, message, hints, onEvent);
        writeLine({ type: 'done', conversation_id: conversationId, ...result });
        if (!res.writableEnded && !res.destroyed) res.end();
        return;
      }

      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `未知路径 ${req.method} ${url.pathname}` } });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // H-15: same whitelist shape as Python logfmt (route only here;
      // conversation keys ride the prompt path's own structured lines).
      // error_code here is a LOG-internal word (not a wire code — the
      // §4.15 table governs response bodies only).
      logLine(err instanceof BadRequestError ? 'WARN' : 'ERROR', 'wwp-agent-sidecar', 'http.error',
        { route: url.pathname, error_code: err instanceof BadRequestError ? 'BAD_REQUEST' : 'INTERNAL', message: detail });
      if (err instanceof BadRequestError) {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: detail } });
        return;
      }
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: detail } });
      } else if (!res.writableEnded && !res.destroyed) {
        // D-M4: stream failure line carries conversation_id like the contract.
        const cid = (() => { try { return new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('conversation_id') || ''; } catch { return ''; } })();
        res.write(`${JSON.stringify({ type: 'turn.failed', conversation_id: cid, error_code: 'INTERNAL', message: detail })}\n`);
        res.end();
      }
    }
  });
  return server;
}

/** Exported for the smoke test: sessions registry + tools wiring without HTTP. */
export { SessionManagerRegistry };

async function main(): Promise<void> {
  // Node fetch does not automatically use shell proxy settings on Node 22.
  // Keep Python callbacks on loopback even when NO_PROXY was not configured.
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
    setGlobalDispatcher(new EnvHttpProxyAgent({
      noProxy: [process.env.no_proxy ?? process.env.NO_PROXY, '127.0.0.1', 'localhost', '::1'].filter(Boolean).join(','),
    }));
  }
  const config = configFromEnv();
  const registry = new SessionManagerRegistry(config);
  const server = createSidecarServer(registry, piVersion(), config.studioToken, config.instanceId);
  const port = config.port;
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  console.log(`[wwp-agent-sidecar] listening on http://127.0.0.1:${port} (pi ${piVersion()})`);
  const shutdown = () => {
    registry.disposeAll();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const entry = process.argv[1] ? fileURLToPath(import.meta.url) === process.argv[1] : false;
if (entry) {
  main().catch((err) => {
    console.error('[wwp-agent-sidecar] fatal:', err);
    process.exit(1);
  });
}
