import React, { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Flame, Layers, MessagesSquare, Moon, PackageCheck, RefreshCw, Sun } from "lucide-react";
import { buildHash, parseHash, type SectionKey } from "@/lib/router";
import { useSessionQuery } from "@/lib/query";
import { useUiStore } from "@/lib/stores/ui";
import { cn } from "@/lib/helpers";
import { Button } from "@/components/ui/primitives";
import { PipelineHubView } from "@/views/PipelineHubView";
import { TrendsView } from "@/views/TrendsView";
import { CatalogView } from "@/views/CatalogView";
import { SkillsView } from "@/views/SkillsView";
import { ChatView } from "@/views/ChatView";

const SECTION_LABELS: Record<SectionKey, string> = {
  chat: "对话创作",
  pipeline: "在研壁纸库",
  trends: "灵感与热点",
  catalog: "成品壁纸库",
  skills: "技能与自进化",
};

export function App() {
  const queryClient = useQueryClient();
  const dark = useUiStore((st) => st.dark);
  const toastMsg = useUiStore((st) => st.toastMsg);
  const setDark = useUiStore((st) => st.setDark);
  const setToastMsg = useUiStore((st) => st.setToastMsg);
  const setPrefill = useUiStore((st) => st.setPrefill);
  const consumePrefill = useUiStore((st) => st.consumePrefill);
  const prefill = useUiStore((st) => st.prefill);
  const [route, setRoute] = React.useState(() => parseHash(window.location.hash));
  const sessionQuery = useSessionQuery();
  const demo = Boolean(sessionQuery.data?.demo);

  useEffect(() => {
    const onHash = () => {
      setRoute(parseHash(window.location.hash));
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(""), 4200);
    return () => window.clearTimeout(t);
  }, [toastMsg, setToastMsg]);

  // Half-protocol (plan §3.1): callers pass buildHash(...) output WITH "#".
  // Normalize to exactly one leading "#" for the same-hash comparison.
  const navigate = (nextHash: string) => {
    const formatted = "#" + nextHash.replace(/^#+/, "");
    if (window.location.hash === formatted) {
      void queryClient.invalidateQueries();
      setRoute(parseHash(formatted));
    } else {
      window.location.hash = formatted;
    }
  };

  const navigateWithPrefill = (hashWithSharp: string, text: string) => {
    // prefill must NOT remount ChatView (it destroyed the live scene);
    // deliver it through the stable store channel instead and let ChatView
    // apply the empty/conflict rules.
    setPrefill(text);
    navigate(hashWithSharp);
  };

  const navItems: { key: SectionKey; label: string; icon: React.ReactNode }[] = [
    { key: "chat", label: "对话创作", icon: <MessagesSquare className="h-4 w-4" /> },
    { key: "pipeline", label: "在研壁纸库", icon: <Layers className="h-4 w-4" /> },
    { key: "trends", label: "灵感与热点", icon: <Flame className="h-4 w-4" /> },
    { key: "catalog", label: "成品壁纸库", icon: <PackageCheck className="h-4 w-4" /> },
  ];

  const activeNav: SectionKey =
    route.section === "chat" && route.subId ? "chat" : route.section === "skills" ? "chat" : route.section;
  const skillHint = route.query.skill || undefined;

  return (
    <div className="min-h-screen flex flex-col md:flex-row bg-background text-foreground">
      <aside className="md:fixed md:inset-y-0 md:left-0 md:w-60 z-20 flex flex-col border-b md:border-b-0 md:border-r border-sidebar-border bg-sidebar text-sidebar-foreground">
        <div className="flex h-14 items-center gap-2.5 px-5 border-b border-sidebar-border">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-primary text-primary-foreground text-xs font-bold shadow-sm">W</div>
          <div className="leading-tight">
            <div className="text-sm font-semibold tracking-tight text-foreground">WorldWallpaper</div>
            <div className="text-[11px] text-muted-foreground">AI 创作工作台</div>
          </div>
        </div>
        <nav className="flex md:flex-col gap-1 p-3 overflow-x-auto" aria-label="工作台导航">
          {navItems.map((item) => {
            const active = activeNav === item.key;
            return (
              <a
                key={item.key}
                href={buildHash({ section: item.key })}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap",
                  active ? "bg-sidebar-accent text-sidebar-accent-foreground shadow-sm" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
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
            <Button type="button" variant="ghost" size="icon" onClick={() => setDark(!dark)} title="切换深浅色主题">
              {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </Button>
          </div>
          <p className="px-2 text-[11px] leading-relaxed text-muted-foreground">技能通过对话中的 / 面板唤出；旧深链 #skills 仍可达编辑页。</p>
        </div>
      </aside>

      <div className="flex-1 md:pl-60 flex flex-col min-w-0">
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
            <Button variant="outline" size="xs" onClick={() => void queryClient.invalidateQueries()} title="重新读取本地项目状态">
              <RefreshCw className="h-3 w-3" /> 刷新
            </Button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-5 md:px-6">
          {route.section === "chat" ? (
            <ChatView
              wid={route.subId || undefined}
              navigate={navigate}
              prefill={prefill}
              skillHint={skillHint}
              onConsumePrefill={consumePrefill}
            />
          ) : route.section === "pipeline" ? (
            <PipelineHubView navigate={navigate} />
          ) : route.section === "trends" ? (
            <TrendsView trendId={route.subId} navigate={navigate} navigateWithPrefill={navigateWithPrefill} />
          ) : route.section === "catalog" ? (
            <CatalogView navigate={navigate} />
          ) : (
            <SkillsView skillId={route.subId} navigate={navigate} />
          )}
        </main>
      </div>

      {toastMsg ? (
        <div
          role="status"
          className="fixed top-16 right-6 z-50 rounded-lg border bg-foreground px-4 py-2.5 text-xs font-medium text-background shadow-lg transition-all animate-in fade-in slide-in-from-top-2"
        >
          {toastMsg}
        </div>
      ) : null}
    </div>
  );
}
