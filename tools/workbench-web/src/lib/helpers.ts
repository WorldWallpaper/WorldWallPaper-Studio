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
