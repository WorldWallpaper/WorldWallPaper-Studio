# WorldWallpaper Agent Sidecar (Pi)

Pi sidecar for WorldWallpaper: a loopback HTTP agent harness that lets an LLM
autonomously call domain tools. Tool *execution* stays in Python
(`POST /studio-api/agent-tools/<tool_name>`); this process only runs the Pi
tool loop, owns `conversation_id -> Pi session` mapping, session
serialization, and event projection.

Design contract for this sidecar (tool parameters, system-prompt boundary
rules, HTTP bridge, and event projection) is described by the tool
schemas in `src/tools.ts` / `src/prompt.ts` together with the Python tool
end at `POST /studio-api/agent-tools/<tool_name>`.

## Versions (pinned, no ranges)

| Package | Version | Why |
|---|---|---|
| `node` | `>=22.19.0` | pi-coding-agent / pi-ai 1.10.0 engines |
| `@earendil-works/pi-coding-agent` | `1.10.0` | latest stable (verified) |
| `@earendil-works/pi-ai` | `1.10.0` | matching pi-ai for 1.10.0 |
| `undici` | `8.12.4` | honors proxy environment settings for outgoing model requests |
| `typebox` | `1.3.27` | matches pi-coding-agent deps; `ToolDefinition.parameters` is a typebox schema in 1.10.0 (`Type` is imported from `typebox`, not from `@earendil-works/pi-ai`) |
| `typescript` (dev) | `5.9.3` | build only |
| `@types/node` (dev) | `22.18.6` | build only |

Exact versions are locked in `package.json` + `package-lock.json`. Do not
float to `latest`.

## Run

```sh
cd tools/agent-sidecar
npm install          # exact versions from package-lock.json
npm run build        # tsc -> dist/
npm start            # node dist/index.js
```

Environment:

| Variable | Default | Meaning |
|---|---|---|
| `WWP_AGENT_SIDECAR_PORT` | `4319` | listen port (binds `127.0.0.1` only) |
| `WWP_AGENT_MODEL` | _(unset)_ | `provider/model-id`; unset prefers the local Codex Responses endpoint, then Pi defaults |
| `CODEX_HOME` | `~/.codex` | Directory containing `config.toml` and `auth.json` |
| `WWP_CODEX_BASE_URL`, `WWP_CODEX_MODEL` | _(unset)_ | Paired overrides for the local Responses endpoint and model |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` | _(unset)_ | Proxy settings for model requests; loopback tool callbacks always bypass the proxy |
| `WWP_AGENT_FAKE_MODEL` | _(unset)_ | `1` = local fake provider (pi-ai `fauxProvider`); never in production |
| `WWP_STUDIO_BASE_URL` | `http://127.0.0.1:8787` | Python studio base URL for tool callbacks |
| `WWP_STUDIO_TOKEN` | _(unset)_ | forwarded as `_studio_token` in tool callback bodies |
| `WWP_AGENT_CWD` | `process.cwd()` | cwd handed to Pi sessions |

## HTTP API

### `GET /agent/health`

```json
{ "ok": true, "pi_version": "1.10.0", "model": "anthropic/claude-sonnet-4-5" }
```

`ok:false` (with `error`) when no model/credential can be resolved locally.
This checks configuration only: `ok:true` does not validate the key with the
remote service. Real request failures surface as `turn.failed` and `done.error`.

The local `wwp-codex` provider reads `CODEX_HOME/auth.json` at request time.
A nonempty `OPENAI_API_KEY` in that file takes precedence over the shell's
`OPENAI_API_KEY`; the environment is a fallback when the file has no API key.
Pi credentials do not override this local provider. Keys are never copied into
the repository. This provider calls the configured Responses endpoint directly;
it does not launch the Codex CLI or reuse its conversation.

### `POST /agent/prompt`

Request:

```json
{
  "conversation_id": "conv-1",
  "message": "把猫改大一点",
  "workspace_id": "ws-1",
  "current_work_id": "cat_cloud",
  "skill_refs": ["wallpaper-concept-art"],
  "attachments": [{ "kind": "reference", "url": "https://…" }]
}
```

`current_work_id` is injected into the system context **only as a hint**
("the work currently open in the UI"). It is never a required tool argument
nor a default write target; the model must still `list_wallpapers` /
`get_wallpaper` to confirm the `wid` before modifying anything.

Streaming (default): `Accept: application/x-ndjson` (or no Accept) returns
NDJSON — one normalized event per line:

| Line | Fields |
|---|---|
| `message.delta` | `{conversation_id, delta}` |
| `tool.started` | `{conversation_id, name, args}` |
| `tool.completed` | `{conversation_id, name, ok, error_code?}` |
| `approval.requested` | `{conversation_id, tool, error:{code,message,hint?}}` |
| `turn.failed` | `{conversation_id, error_code, message}` |
| `turn.cancelled` | `{conversation_id}` |
| `done` (terminal) | `{conversation_id, reply, tool_calls:[{name,args,ok,error_code?}], pending_interaction?, error?}` |

Non-streaming: `Accept: application/json` or `?format=json` returns the
terminal object directly as JSON.

How the Gateway/frontend should consume: forward `message.delta` into the
chat bubble incrementally; render `tool.started/completed` as restrained
process hints (tool names optional); render `approval.requested` /
`pending_interaction` as the confirmation card; treat `done` (or stream
end) as turn completion. Long-running domain tools (`generate_concept`,
`build_wallpaper`, `run_checks`) return a job handle immediately from
Python, so a turn never blocks on them; completion arrives later as Python
events keyed by `conversation_id/wid/job_id`.

Concurrency: prompts for the **same** `conversation_id` are serialized.
A prompt arriving mid-stream is queued and delivered with Pi's
`streamingBehavior: 'followUp'` once the current turn settles (queue cap
`8`, then structured `QUEUE_FULL`). Use `steer` only via a future explicit
flag; default is always `followUp` so no message is lost mid-turn.

Errors are structured, never crashes: model unavailable →
`{error:{code:'MODEL_UNAVAILABLE', message, hint}}`; Python down →
tool result `TOOL_UNAVAILABLE` fed back to the model (see Tools).

### `POST /agent/cancel`

```json
{ "conversation_id": "conv-1" }  ->  { "ok": true, "cancelled": true }
```

Aborts the running turn (`session.abort()`); queued prompts still settle
with structured results.

## Tools

12 domain tools registered as Pi `customTools`. Built-in coding tools
(`read/write/edit/bash/grep/find/ls`) are **never** registered: sessions are
created with `tools: [...domain names]` (allowlist) **and**
`excludeTools: [...builtins]` (denylist). Note 1.10.0's `sdk.d.ts`:
`tools: []` would disable custom tools too ("An empty list, like
`noTools:'all'`, disables MCP tools too"), so the allowlist must name the
domain tools explicitly.

Each tool's `execute` POSTs to Python:

```
POST {WWP_STUDIO_BASE_URL}/studio-api/agent-tools/<tool_name>
{ "_studio_token"?: "...", "conversation_id": "...", "params": { ... } }
-> { "ok": true, "data": {...} } | { "ok": false, "error": { "code", "message", "hint"?, "retryable"? } }
```

The envelope is fed back to the model verbatim (including `hint` /
`retryable`) as an `isError` tool result on failure, so the model can
self-correct. If Python is unreachable/unparseable the tool
returns:

```json
{ "ok": false, "error": { "code": "TOOL_UNAVAILABLE", "message": "…",
  "hint": "Python 工具端尚未启动", "retryable": true } }
```

It never throws; a dead Python backend cannot crash the sidecar.

### Tool parameter contract (mirrored in TS schemas, enforced by the Python end)

Division of labour: the main model reasons and fills structured parameters.
Patch tools (`revise_plan`/`revise_catalog`) only validate + persist the
structured patch — they never run a hidden sub-model. Explicit draft tools
(`draft_plan`/`draft_catalog`) are the only place a second model may
generate a candidate; it is returned in full, not written, for main-model
review. Craft rules live in skills (`list_skills`/`load_skill`); calling a
guarded tool before a successful `load_skill` in the same conversation
returns `VALIDATION_FAILED` prompting `load_skill` first (guard state is
sidecar-memory only). `generate_concept` requires an explicit `prompt`
composed by the main model.

| Tool | Params (required first) | Returns (Python `data`) |
|---|---|---|
| `list_wallpapers` | `query?`, `stage?` | `{wallpapers:[{wid,title,subtitle,stage,version,updated,action_needed}],count}` |
| `get_wallpaper` | `wid` | archive summary: `attributes/plan/concepts/stage/version/plan_digest/jobs/pending_interactions` |
| `create_wallpaper` | `idea`, `references?[{url,title?,borrow?}]`, `skill_refs?[]`, `initial_patch?`, `suppress_auto_draft?` | `{wid,stage,version,plan_digest,title,needs_approval,pending_interactions,draft_started}` — with `initial_patch` the patch is persisted and no async draft is started (so no ghost draft can overwrite it); `draft_started` is true only when an async draft may still run and overwrite the skeleton |
| `revise_plan` | `wid`, `patch{attributes?,plan?}`, `reference_wids?[]` | `{wid,version,plan_digest,changes[],needs_approval,pending_interaction}` — patch mode only: merge the partial patch over current values and persist; the old `instruction` parameter was removed (passing it is rejected with `VALIDATION_FAILED`) |
| `draft_plan` | `idea` XOR (`wid`+`instruction`), `reference_wids?[]` | `{attributes,plan,reply_summary}` (+ `wid` in revise mode) — explicit candidate only, never written; version/stage unchanged |
| `generate_concept` | `wid`, `prompt`, `roles?[]`, `reference_wids?[]` | async `{wid,job_id,thread_id,status,roles,plan_digest}` — `prompt` is required (composed by the main model after `load_skill`); the tool only prepends the fixed portrait-format prefix, no brief/evo splicing. `roles` defaults from `requires_action_image` |
| `build_wallpaper` | `wid`, `note?` | async `{wid,job_id,thread_id,status,stage,version,pending,pending_interactions}` |
| `revise_catalog` | `wid`, `patch{aspect_note?,supported_aspects?,tags?,archived_paths?}` | `{wid,catalog,changes[]}` — patch mode only; `confirmed` is not patchable (final confirmation stays behind the human gate); old `instruction` removed/rejected |
| `draft_catalog` | `wid`, `instruction` | `{wid,catalog,reply_summary}` — explicit candidate only, never written |
| `run_checks` | `wid`, `mode: simulator\|device` | `{wid,mode,thread_id,status}` (async while pending) |
| `get_job_status` | `wid`, `job_id?` | `{wid,stage,version,running,latest,artifacts[]}` (+ `requested` when `job_id` given) |
| `cancel_job` | `wid`, `job_id?` | `{wid,cancelled:true}` |
| `propose_preferences` | `wid`, `patches{}` | `{wid,proposal_id,diff[],needs_approval,note}` — proposal only, never written directly |
| `get_preferences` | `wid` | confirmed `attributes/plan/catalog` summary |
| `list_skills` | _(none)_ | `{skills:[{name,description,path}]}` from `.agents/skills/*/SKILL.md` frontmatter (`name`/`description` only, no body) |
| `load_skill` | `name` | `{name,instruction,path}` — only names returned by `list_skills`; path-traversal names (`../`, `/`, `\\`, unknown) are rejected with `VALIDATION_FAILED` |

All object schemas set `additionalProperties: false` (including nested
`references[]` items) so stray LLM-invented fields fail validation instead
of being silently forwarded. Python validates again authoritatively.

Note on optimistic locking: modification tools do not take `version` /
`plan_digest` parameters, so TS and Python schemas match exactly. If
Python adopts them later, add them as optional fields on both sides
together.

### Python error codes (passed through, not remapped)

`WALLPAPER_NOT_FOUND` / `VERSION_CONFLICT` / `STAGE_NOT_ALLOWED` /
`NEEDS_APPROVAL` / `JOB_RUNNING` / `REFERENCE_READONLY` /
`VALIDATION_FAILED` / `TOOL_UNAVAILABLE`. `NEEDS_APPROVAL` additionally
surfaces as `pending_interaction` + `approval.requested`.

## Pi 1.10.0 API notes (verified against installed `.d.ts`)

Shapes below follow 1.10.0:

- `createAgentSession({ cwd, agentDir, model, modelRuntime, tools,
  excludeTools, customTools, sessionManager, resourceLoader,
  settingsManager, thinkingLevel })` → `{ session }`.
- `SessionManager.inMemory(cwd?)` **exists** in 1.10.0; we pass only `cwd`.
- `DefaultResourceLoader({ cwd, agentDir, noExtensions, noSkills,
  noPromptTemplates, noThemes, noContextFiles, systemPromptOverride })` +
  `reload()`; `SettingsManager.inMemory({ retry: {...} })`.
- `session.prompt(text, { streamingBehavior? })`, `session.subscribe(fn)`,
  `session.abort()`, `session.waitForIdle()`, `session.dispose()`,
  `session.agent.state.tools`, `session.isStreaming`.
- Events: `message_update` (`assistantMessageEvent.type === 'text_delta'`),
  `tool_execution_start/update/end`, `agent_end`, `agent_settled`,
  `queue_update`, `compaction_*`.
- Tool results: `execute` returns `{ content, details, isError? }`;
  `isError: true` reports failure without throwing (model still continues).
- Model resolution via `ModelRuntime.create()` → `getModel(provider, id)`,
  `hasConfiguredAuth(provider)`, `getAvailable()`.

## Fake model mode (local smoke only)

`WWP_AGENT_FAKE_MODEL=1` registers a pi-ai faux provider
(`fauxProvider` from `@earendil-works/pi-ai`, exported from the main entry
in 1.10.0) with scripted replies: user turn → `list_wallpapers` tool call,
tool result → short text. No real provider is contacted. The smoke test
points `WWP_STUDIO_BASE_URL` at a dead port so the tool exercises the
`TOOL_UNAVAILABLE` path.

## Sessions & recovery

In-process `Map<conversation_id, AgentSession>` only. **Restarting the
sidecar drops Pi sessions.** The Python conversation store
(`conversations/<id>.json`) is the recovery authority: after a
restart the Gateway recreates the session and the model re-reads state via
`list/get` tools instead of relying on Pi memory. Critical state
(`wid`, `version`, `plan_digest`) must come from tools, not conversation
memory.

## Layout

```
src/index.ts    HTTP server (/agent/health|prompt|cancel), env config
src/session.ts  SessionManagerRegistry: create/serialize/cancel, model resolution, event projection
src/tools.ts    16 domain tools + Python bridge (TOOL_UNAVAILABLE on transport failure)
src/prompt.ts   system prompt (autonomy boundaries + skill loading) + per-turn context hints (current_work_id as hint only)
scripts/smoke.mjs  credential-free smoke (fake model + dead Python)
```

## Verify

```sh
npm install   # exact versions
npm run build # tsc must pass
npm run test:auth # local HTTP regression: credential precedence/rotation and 401 propagation
npm run smoke # fake model: tools non-empty, built-ins disabled, health OK, TOOL_UNAVAILABLE structured
```

## Known limits

- No real model credentials on the dev machine by default: `health`
  reports `ok:false` with an explicit error. Configure the local Codex API
  key or another Pi provider before running real turns.
- Sessions are volatile (see above); history recovery is the Gateway's job.
- `thinkingLevel: 'off'` is fixed for predictable tool-loop behavior;
  revisit when model/tool quality data exists.
- Tool timeout defaults to 120s per Python call (long tasks return job
  handles, so this only bounds genuine hangs).
