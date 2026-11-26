import React, { useEffect, useState } from "react";
import {
  ArrowUpRight,
  Flame,
  Layers,
  Moon,
  PackageCheck,
  RefreshCw,
  Sparkles,
  Sun,
} from "lucide-react";
import { studioGet } from "@/lib/client";
import { cn } from "@/lib/helpers";
import { Button, Separator } from "@/components/ui/primitives";
import { PipelineHubView } from "@/views/PipelineHubView";
import { PipelineDetailView } from "@/views/PipelineDetailView";
import { TrendsView } from "@/views/TrendsView";
import { CatalogView } from "@/views/CatalogView";
import { SkillsView } from "@/views/SkillsView";

type SectionKey = "pipeline" | "trends" | "catalog" | "skills";

const SECTION_LABELS: Record<SectionKey, string> = {
  pipeline: "创作流水线",
  trends: "灵感与热点",
  catalog: "成品壁纸库",
  skills: "技能与自进化",
};

function parseRoute(hash: string): { section: SectionKey; subId: string } {
  const clean = (hash || "").replace(/^#/, "") || "pipeline";
  const [path] = clean.split("?");
  const [rawSec, ...rest] = path.split("/");
  const section: SectionKey =
    rawSec === "trends" || rawSec === "catalog" || rawSec === "skills" ? rawSec : "pipeline";
  return { section, subId: decodeURIComponent(rest.join("/")) };
}

export function App() {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  const [demo, setDemo] = useState<boolean>(false);
  const [dark, setDark] = useState<boolean>(false);
  const [toastMsg, setToastMsg] = useState<string>("");
  const [refreshTick, setRefreshTick] = useState<number>(0);
  const [drawerPad, setDrawerPad] = useState<"none" | "side" | "wide">("none");

  useEffect(() => {
    const onHash = () => {
      setRoute(parseRoute(window.location.hash));
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onHash);
    studioGet<{ demo: boolean }>("session")
      .then((s) => setDemo(Boolean(s.demo)))
      .catch(() => {});
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(""), 4200);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  const navigate = (nextHash: string) => {
    const formatted = "#" + nextHash.replace(/^#/, "");
    if (window.location.hash === formatted) {
      setRefreshTick((n) => n + 1);
    } else {
      window.location.hash = formatted;
    }
  };

  const navItems: { key: SectionKey; label: string; icon: React.ReactNode }[] = [
    { key: "pipeline", label: "创作流水线", icon: <Layers className="h-4 w-4" /> },
    { key: "trends", label: "灵感与热点", icon: <Flame className="h-4 w-4" /> },
    { key: "catalog", label: "成品壁纸库", icon: <PackageCheck className="h-4 w-4" /> },
    { key: "skills", label: "技能与自进化", icon: <Sparkles className="h-4 w-4" /> },
  ];

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-background text-foreground">
      {/* shadcn/ui Sidebar */}
      <aside className="md:fixed md:inset-y-0 md:left-0 md:w-60 z-20 flex flex-col border-b md:border-b-0 md:border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
        <div className="flex h-14 items-center gap-2.5 px-5 border-b border-sidebar-border">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary text-primary-foreground text-xs font-bold shadow-sm">
            W
          </div>
          <div className="leading-tight">
            <div className="text-sm font-semibold tracking-tight text-foreground">WorldWallpaper</div>
            <div className="text-[11px] text-muted-foreground">AI 创作工作台</div>
          </div>
        </div>

        <nav className="flex md:flex-col gap-1 p-3 overflow-x-auto" aria-label="工作台导航">
          {navItems.map((item) => {
            const active = route.section === item.key;
            return (
              <a
                key={item.key}
                href={`#${item.key}`}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap",
                  active
                    ? "bg-sidebar-accent text-sidebar-accent-foreground shadow-sm"
                    : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                )}
              >
                {item.icon}
                <span>{item.label}</span>
              </a>
            );
          })}
        </nav>

        <div className="hidden md:flex mt-auto flex-col gap-2 p-3 border-t border-sidebar-border">
          <div className="flex items-center justify-between px-2 py-1 text-xs text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-emerald-500" />
              {demo ? "隔离演示项目" : "本地项目"}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => setDark((d) => !d)}
              title="切换深浅色主题"
            >
              {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </Button>
          </div>
        </div>
      </aside>

      {/* Main Content Shell */}
      <div
        className={cn(
          "flex-1 md:pl-60 flex flex-col min-w-0 transition-[padding] duration-200",
          drawerPad === "side" && "xl:pr-[420px]",
          drawerPad === "wide" && "xl:pr-[560px]"
        )}
      >
        <header className="sticky top-0 z-10 flex h-14 items-center justify-between gap-4 border-b bg-background/95 px-6 backdrop-blur">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>WorldWallpaper</span>
            <span>/</span>
            <strong className="font-medium text-foreground">{SECTION_LABELS[route.section]}</strong>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="xs" asChild>
              <a href="/preview/index.html" target="_blank" rel="noopener">
                独立模拟器 <ArrowUpRight className="h-3 w-3" />
              </a>
            </Button>
            <Button
              variant="outline"
              size="xs"
              onClick={() => setRefreshTick((t) => t + 1)}
              title="重新读取本地项目状态"
            >
              <RefreshCw className="h-3 w-3" /> 刷新
            </Button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-6xl flex-1 px-6 py-7">
          {route.section === "pipeline" ? (
            route.subId ? (
              <PipelineDetailView
                wid={route.subId}
                navigate={navigate}
                notify={setToastMsg}
                refreshTick={refreshTick}
                onDrawerPaddingChange={setDrawerPad}
              />
            ) : (
              <PipelineHubView navigate={navigate} notify={setToastMsg} refreshTick={refreshTick} />
            )
          ) : route.section === "trends" ? (
            <TrendsView
              trendId={route.subId}
              navigate={navigate}
              notify={setToastMsg}
              refreshTick={refreshTick}
            />
          ) : route.section === "catalog" ? (
            <CatalogView navigate={navigate} notify={setToastMsg} refreshTick={refreshTick} />
          ) : (
            <SkillsView
              skillId={route.subId}
              navigate={navigate}
              notify={setToastMsg}
              refreshTick={refreshTick}
            />
          )}
        </main>
      </div>

      {/* Sonner-style Top-Right Toast */}
      {toastMsg ? (
        <div
          role="status"
          className={cn(
            "fixed top-16 z-50 rounded-lg border bg-foreground px-4 py-2.5 text-xs font-medium text-background shadow-lg transition-all animate-in fade-in slide-in-from-top-2",
            drawerPad === "side"
              ? "right-6 xl:right-[440px]"
              : drawerPad === "wide"
              ? "right-6 xl:right-[580px]"
              : "right-6"
          )}
        >
          {toastMsg}
        </div>
      ) : null}
    </div>
  );
}
