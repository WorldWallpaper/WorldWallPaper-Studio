import { create } from "zustand";

/** 前端重构 §4.2：导航折叠的唯一持久化键名（禁止 `ww-nav` 等别名）。 */
export const NAV_COLLAPSED_KEY = "wwp-nav-collapsed";

function readNavCollapsed(): boolean {
  try {
    return window.localStorage.getItem(NAV_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

function writeNavCollapsed(v: boolean): void {
  try {
    window.localStorage.setItem(NAV_COLLAPSED_KEY, v ? "1" : "0");
  } catch {}
}

interface UiState {
  dark: boolean;
  toastMsg: string;
  prefill: string;
  /** 左导航是否折叠为图标轨（前端重构痛点一，纯本地偏好，不进 URL）。 */
  navCollapsed: boolean;
  setDark: (v: boolean | ((prev: boolean) => boolean)) => void;
  notify: (msg: string) => void;
  setToastMsg: (msg: string) => void;
  setPrefill: (text: string) => void;
  consumePrefill: () => void;
  setNavCollapsed: (v: boolean) => void;
  toggleNav: () => void;
}

export const useUiStore = create<UiState>()((set) => ({
  dark: false,
  toastMsg: "",
  prefill: "",
  navCollapsed: readNavCollapsed(),
  setDark: (v) => set((s) => ({ dark: typeof v === "function" ? (v as (p: boolean) => boolean)(s.dark) : v })),
  notify: (msg) => set({ toastMsg: msg }),
  setToastMsg: (msg) => set({ toastMsg: msg }),
  setPrefill: (text) => set({ prefill: text }),
  consumePrefill: () => set({ prefill: "" }),
  setNavCollapsed: (v) => {
    writeNavCollapsed(v);
    set({ navCollapsed: v });
  },
  toggleNav: () =>
    set((s) => {
      const next = !s.navCollapsed;
      writeNavCollapsed(next);
      return { navCollapsed: next };
    }),
}));

/** Stable notify function for views (no prop drilling). */
export function notify(msg: string): void {
  useUiStore.getState().notify(msg);
}
