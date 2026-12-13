/** Shared send state-machine types for ChatView (extracted so the chat
 * store can type localTurns without importing the component module). */
export type TurnStatus =
  | "sending"
  | "awaiting"
  | "queued"
  | "queued-paused"
  | "done"
  | "failed"
  | "partial"
  | "stopped"
  | "unknown";

export interface LocalTurn {
  localId: string;
  clientRequestId: string;
  text: string;
  skillRefs: string[];
  attachments: any[];
  convId: string | null;
  workId: string;
  at: number;
  status: TurnStatus;
  error?: string;
  unknownNote?: string;
  answerPresent?: boolean;
  questionId?: string;
  fromServerQueue?: boolean;
}
