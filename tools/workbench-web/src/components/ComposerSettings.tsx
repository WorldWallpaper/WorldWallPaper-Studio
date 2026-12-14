import { SlidersHorizontal } from "lucide-react";
import { Button, Switch } from "@/components/ui/primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/overlays";

/**
 * 参数收纳（前端重构痛点四，§3.4）：删除常驻参数栏后，画幅/风格只读行与
 * 开发者模式开关收进输入区工具条「参数」按钮的 Popover。devMode 状态与
 * steps 展开行为由 ChatView 持有，本组件仅展示当前作品参数（无作品时
 * 显示「暂无作品参数」）并回调切换 devMode。
 */
export function ComposerSettings({
  aspectsText,
  styleText,
  hasView,
  devMode,
  onToggleDevMode,
}: {
  /** 当前作品画幅文案（如 "9:20、9:16"），无作品时可传空 */
  aspectsText: string;
  /** 当前作品风格文案，无作品时可传空 */
  styleText: string;
  hasView: boolean;
  devMode: boolean;
  onToggleDevMode: (v: boolean) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="icon-sm" className="h-8 w-8 shrink-0" aria-label="参数设置" title="参数设置（画幅 / 风格 / 开发者模式）">
          <SlidersHorizontal className="h-4 w-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        collisionPadding={8}
        className="w-64 rounded-xl border bg-popover p-3 text-popover-foreground shadow-lg outline-none"
      >
        <p className="text-xs font-semibold">当前作品参数</p>
        {hasView ? (
          <div className="mt-2 space-y-1 text-xs">
            <p><span className="text-muted-foreground">画幅</span> <span className="ml-2">{aspectsText || "待定"}</span></p>
            <p><span className="text-muted-foreground">风格</span> <span className="ml-2">{styleText || "待定"}</span></p>
          </div>
        ) : (
          <p className="mt-2 text-xs text-muted-foreground">暂无作品参数</p>
        )}
        <div className="mt-3 flex items-center justify-between border-t pt-3">
          <span className="text-xs">开发者模式</span>
          <Switch checked={devMode} onCheckedChange={onToggleDevMode} aria-label="开发者模式" />
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">开启后可查看每一步的执行细节。</p>
      </PopoverContent>
    </Popover>
  );
}
