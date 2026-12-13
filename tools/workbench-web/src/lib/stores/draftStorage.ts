/**
 * localStorage pure functions extracted verbatim from ChatView
 * (keys and formats byte-compatible; see plan §4.4).
 */

export const bucketOf = (convId?: string | null) => convId || "pending";
export const draftKeyFor = (convId?: string | null) => `wwp-draft:${bucketOf(convId)}`;
export const outboxKeyFor = (convId?: string | null) => `wwp-outbox:${bucketOf(convId)}`;
export const qeditKeyFor = (id: string) => `wwp-qedit:${id}`;
export const confirmKeyFor = (wid: string) => `wwp-confirm:${wid}`;

export function readDraftKey(convId?: string | null): string {
  try {
    return localStorage.getItem(draftKeyFor(convId)) || "";
  } catch {
    return "";
  }
}

export function writeDraftKey(convId: string | null | undefined, text: string): void {
  try {
    if (text) localStorage.setItem(draftKeyFor(convId), text);
    else localStorage.removeItem(draftKeyFor(convId));
  } catch {}
}

/** One-time migration of the legacy global `wwp-draft` key. */
export function migrateLegacyDraft(): void {
  try {
    const legacy = localStorage.getItem("wwp-draft");
    if (legacy == null) return;
    if (!localStorage.getItem(draftKeyFor(null))) localStorage.setItem(draftKeyFor(null), legacy);
    localStorage.removeItem("wwp-draft");
  } catch {}
}

export function readOutbox<T extends { localId?: string; text?: string; status?: string }>(key: string): T[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr.filter((t) => t && typeof t === "object" && t.localId && typeof t.text === "string");
  } catch {
    return [];
  }
}

export function writeOutbox<T extends { status?: string }>(key: string, turns: T[]): void {
  try {
    const keep = turns.filter((t) => !["done", "partial"].includes(t.status || ""));
    // Cap 50/conversation, dropping the oldest unknown/stopped first.
    let capped = keep;
    if (capped.length > 50) {
      capped = capped.filter((t) => !["unknown", "stopped"].includes(t.status || ""));
      if (capped.length > 50) capped = capped.slice(capped.length - 50);
    }
    if (capped.length) localStorage.setItem(key, JSON.stringify(capped));
    else localStorage.removeItem(key);
  } catch {}
}
