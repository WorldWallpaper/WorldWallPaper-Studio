import { create } from "zustand";

interface UiState {
  dark: boolean;
  toastMsg: string;
  prefill: string;
  setDark: (v: boolean | ((prev: boolean) => boolean)) => void;
  notify: (msg: string) => void;
  setToastMsg: (msg: string) => void;
  setPrefill: (text: string) => void;
  consumePrefill: () => void;
}

export const useUiStore = create<UiState>()((set) => ({
  dark: false,
  toastMsg: "",
  prefill: "",
  setDark: (v) => set((s) => ({ dark: typeof v === "function" ? (v as (p: boolean) => boolean)(s.dark) : v })),
  notify: (msg) => set({ toastMsg: msg }),
  setToastMsg: (msg) => set({ toastMsg: msg }),
  setPrefill: (text) => set({ prefill: text }),
  consumePrefill: () => set({ prefill: "" }),
}));

/** Stable notify function for views (no prop drilling). */
export function notify(msg: string): void {
  useUiStore.getState().notify(msg);
}
