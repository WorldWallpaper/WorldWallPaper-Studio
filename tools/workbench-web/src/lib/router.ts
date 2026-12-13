export type SectionKey = "chat" | "pipeline" | "trends" | "catalog" | "skills";

export interface ParsedRoute {
  section: SectionKey;
  subId: string;
  query: Record<string, string>;
}

/**
 * Parse a hash string into a route. Semantics frozen from the original
 * App.tsx parseRoute (old deep-link remap, malformed percent-encoding
 * fallback), with two superset robustness fixes: split query on the FIRST
 * "?" and key/value on the FIRST "=".
 */
export function parseHash(hash: string): ParsedRoute {
  const clean = (hash || "").replace(/^#/, "") || "chat";
  const qIdx = clean.indexOf("?");
  const pathPart = qIdx >= 0 ? clean.slice(0, qIdx) : clean;
  const queryPart = qIdx >= 0 ? clean.slice(qIdx + 1) : "";
  const [rawSec, ...rest] = pathPart.split("/");
  const query: Record<string, string> = {};
  for (const pair of queryPart.split("&").filter(Boolean)) {
    const eqIdx = pair.indexOf("=");
    const k = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
    const v = eqIdx >= 0 ? pair.slice(eqIdx + 1) : "";
    try {
      query[decodeURIComponent(k)] = decodeURIComponent(v);
    } catch {
      query[k] = v;
    }
  }
  // Malformed percent-encoding must not white-screen the app.
  let subId = rest.join("/");
  try {
    subId = decodeURIComponent(subId);
  } catch {
    subId = rest.join("/");
  }
  // Old deep-link compat: #pipeline/<id> lands on the chat view for that work.
  if (rawSec === "pipeline" && subId) {
    return { section: "chat", subId, query };
  }
  if (rawSec === "chat" || rawSec === "trends" || rawSec === "catalog" || rawSec === "skills") {
    return { section: rawSec, subId, query };
  }
  if (rawSec === "pipeline") return { section: "pipeline", subId: "", query };
  return { section: "chat", subId, query };
}

/**
 * Build a hash string (WITH leading "#"). subId and query values are
 * encodeURIComponent'ed exactly once — callers must pass raw (unencoded) ids.
 */
export function buildHash(opts: {
  section: SectionKey | string;
  subId?: string;
  query?: Record<string, string>;
}): string {
  let hash = `#${opts.section}`;
  if (opts.subId) hash += `/${encodeURIComponent(opts.subId)}`;
  const entries = opts.query ? Object.entries(opts.query).filter(([, v]) => v !== undefined && v !== "") : [];
  if (entries.length) {
    hash += `?${entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`;
  }
  return hash;
}
