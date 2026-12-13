import { create } from "zustand";
import { migrateLegacyDraft, readDraftKey, writeDraftKey, writeOutbox } from "./draftStorage";
import type { LocalTurn } from "@/views/ChatViewTypes";

/**
 * Chat true-value store (plan §4.4, review N1 option (a)): ONLY draft and
 * localTurns — the two fields with per-conversation-bucket localStorage
 * recovery. convId/activeWid/activeQuestion/skillRefs/attachments/queueEdit/
 * histIdx/sendError stay component-local (unmount resets them, which is the
 * correct semantics and prevents cross-work payload contamination).
 */
interface ChatState {
  draft: string;
  localTurns: LocalTurn[];
  setDraft: (text: string) => void;
  setLocalTurns: (turns: LocalTurn[]) => void;
}

let initialDraft = "";
try {
  migrateLegacyDraft();
  initialDraft = readDraftKey(null);
} catch {}

export const useChatStore = create<ChatState>()((set) => ({
  draft: initialDraft,
  localTurns: [],
  setDraft: (text) => set({ draft: text }),
  setLocalTurns: (turns) => set({ localTurns: turns }),
}));

/** State + per-conversation LS key (caller supplies the bucket convId). */
export function writeDraftToStore(text: string, convId: string | null | undefined): void {
  useChatStore.getState().setDraft(text);
  writeDraftKey(convId || null, text);
}

export function commitTurnsToStore(turns: LocalTurn[], outboxKey: string): void {
  useChatStore.getState().setLocalTurns(turns);
  writeOutbox(outboxKey, turns);
}
