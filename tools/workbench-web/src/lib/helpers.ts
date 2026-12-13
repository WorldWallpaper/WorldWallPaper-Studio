import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export const cn = (...parts: ClassValue[]) => twMerge(clsx(parts));

export const resolveMedia = (src?: string | null): string => {
  if (!src) return "";
  return src.startsWith("wallpapers/assets/") ? `/studio-media/${src}` : src;
};

export const humanBytes = (bytes?: number): string => {
  if (!bytes) return "";
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    : `${Math.round(bytes / 1024)} KB`;
};

export const shortTime = (iso?: string): string => {
  if (!iso) return "";
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime())
    ? ""
    : dt.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

export const shortDate = (iso?: string): string => {
  if (!iso) return "尚无记录";
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime())
    ? iso
    : dt.toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
};

export const viewportCaption = (raw: string): string => {
  const presets: Record<string, string> = {
    "360x800": "竖屏 9:20 (360×800)",
    "360x640": "竖屏 9:16 (360×640)",
    "600x600": "方屏 1:1 (600×600)",
    "800x360": "横屏 20:9 (800×360)",
  };
  return presets[raw] ?? raw;
};

/**
 * Encode a local file as a data URL. Used by the 15 MB upload-reference /
 * upload-concept / upload-package paths (server-side save_uploaded_image
 * enforces the same 15 MB cap). Chat attachments must NOT use this value
 * inline — see encodeChatAttachment below (H4: backend chat content cap is
 * 12000 chars; image binaries travel as references only).
 */
export const encodeLocalFile = (file?: File | null): Promise<string> => {
  if (!file) return Promise.reject(new Error("未选择本地文件。"));
  if (file.size > 15 * 1024 * 1024) return Promise.reject(new Error("单个文件请小于 15 MB。"));
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error("读取本地文件失败。"));
    fr.readAsDataURL(file);
  });
};

/** H4 chat-attachment contract: reject data URLs over the backend 12000-char
 * cap up front (never silently truncate); small text files pass as content,
 * images pass as name/kind references only. */
export const encodeChatAttachment = async (file?: File | null): Promise<{ name: string; kind: string; url: string; content?: string }> => {
  if (!file) throw new Error("未选择本地文件。");
  const isText = file.type.startsWith("text/") || /\.(txt|md)$/i.test(file.name);
  if (isText) {
    const text = await file.text();
    if (text.length > 12000) throw new Error(`文本附件「${file.name}」超出聊天附件上限（12000 字），请拆分或粘贴链接。`);
    return { name: file.name, kind: "text", url: "", content: text };
  }
  // Image (or other binary): reference only — no inline data URL in chat.
  return { name: file.name, kind: "image", url: "" };
};

/** True when a chat attachment carries an inline data URL over the backend cap. */
export const chatAttachmentOverLimit = (a: { content?: string }): boolean =>
  Boolean(a?.content && a.content.length > 12000);

/** 对齐 ZCode `isImeComposingKeyEvent`：中文选词时的 Enter 不触发发送/确认。 */
export const isImeComposing = (e: {
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
  isComposing?: boolean;
  keyCode?: number;
}): boolean => Boolean(e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229);

/** True when the user prefers reduced motion (all smooth scrolls degrade to auto). */
export const motionOK = (): boolean =>
  typeof window === "undefined" || !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

/**
 * Scroll only the timeline container (never ancestors/window) so a card
 * locate or bottom-stick cannot move the whole page. elTop is the target's
 * offsetTop relative to the container's content box.
 */
export const scrollContainerTo = (
  container: HTMLElement | null,
  elTop: number,
  opts?: { mode?: "center" | "top" | "bottom"; behavior?: ScrollBehavior }
): void => {
  if (!container) return;
  let top = elTop;
  const elH = (opts as any)?.elHeight;
  if (opts?.mode === "center") top = elTop - Math.max(0, (container.clientHeight - (typeof elH === "number" ? elH : 200)) / 2);
  if (opts?.mode === "bottom") top = container.scrollHeight;
  container.scrollTo({ top: Math.max(0, top), behavior: opts?.behavior ?? (motionOK() ? "smooth" : "auto") });
};

export const isCoarsePointer = (): boolean =>
  typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
