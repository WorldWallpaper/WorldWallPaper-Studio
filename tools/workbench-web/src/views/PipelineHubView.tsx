import React, { useEffect, useRef, useState } from "react";
import { ArrowUpRight, PackageCheck, Search } from "lucide-react";
import { studioGet, type StageKey, type WpSummary } from "@/lib/client";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Input,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@/components/ui/primitives";

const STEP_NUM: Record<StageKey, number> = {
  planning: 1,
  concept: 2,
  implementation: 3,
  tagging: 4,
  archived: 5,
};

function actionLabel(item: WpSummary): string {
  if (item.thread_running) return "AI 对话修改中…";
  if (item.jobs?.draft?.status === "running") return "AI 规划中…";
  if (item.jobs?.concept?.status === "running") return "AI 生图中…";
  if (item.jobs?.build?.status === "running") return "AI 实施中…";
  return {
    planning: "审阅规划与属性 →",
    concept: "确认概念图 →",
    implementation: "查看自动测试 →",
    tagging: "确认标签与比例 →",
    archived: "查看详情 →",
  }[item.stage];
}

export function PipelineHubView({
  navigate,
  notify,
  refreshTick,
}: {
  navigate: (hash: string) => void;
  notify: (msg: string) => void;
  refreshTick: number;
}) {
  const [items, setItems] = useState<WpSummary[]>([]);
  const [stacks, setStacks] = useState<Record<string, string>>({});
  const [tab, setTab] = useState<string>("decision");
  // D-M11: only auto-switch to "all" before the user manually picks a tab;
  // request sequence guard prevents slow stale list responses overwriting.
  const tabTouchedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const [search, setSearch] = useState<string>("");

  useEffect(() => {
    const seq = ++loadSeqRef.current;
    studioGet<{ items: WpSummary[]; taxonomy: any }>("pipeline/list")
      .then((res) => {
        if (seq !== loadSeqRef.current) return;
        setItems(res.items);
        const map: Record<string, string> = {};
        for (const s of res.taxonomy?.render_stacks || []) {
          map[s.id] = String(s.label).split(" + ")[0];
        }
        setStacks(map);
        const active = res.items.filter((x) => x.stage !== "archived");
        if (!tabTouchedRef.current && active.filter((x) => x.action_needed).length === 0 && active.length > 0) {
          setTab("all");
        }
      })
      .catch((e) => notify(e.message));
  }, [refreshTick]);

  const activeItems = items.filter((x) => x.stage !== "archived");
  const archivedCount = items.length - activeItems.length;
  const counts = {
    decision: activeItems.filter((x) => x.action_needed).length,
    running: activeItems.filter((x) => !x.action_needed).length,
    all: activeItems.length,
  };

  const q = search.trim().toLowerCase();
  const filtered = activeItems.filter((item) => {
    if (tab === "decision" && !item.action_needed) return false;
    if (tab === "running" && item.action_needed) return false;
    if (!q) return true;
    return [item.title, item.subtitle, item.id, item.attributes?.art_style, item.attributes?.category]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">在研壁纸库</h1>
          <p className="text-sm text-muted-foreground mt-1">
            发现与恢复入口：点击作品进入对话恢复创作现场；要做新壁纸，请在对话里直接说想法。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => navigate("trends")}>
            去热点挑选题 <ArrowUpRight className="h-3.5 w-3.5" />
          </Button>
          <Button variant="outline" size="sm" onClick={() => navigate("catalog")}>
            <PackageCheck className="h-3.5 w-3.5" /> 成品库 ({archivedCount})
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={tab} onValueChange={(v) => { tabTouchedRef.current = true; setTab(v); }}>
          <TabsList>
            <TabsTrigger value="decision">等我拍板 ({counts.decision})</TabsTrigger>
            <TabsTrigger value="running">自动执行与实测 ({counts.running})</TabsTrigger>
            <TabsTrigger value="all">全部在研 ({counts.all})</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="relative w-64">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索名称、风格或分类…"
            className="pl-8"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <Card className="p-10 text-center text-sm text-muted-foreground">
          当前分组暂无待处理壁纸。去对话里说一句想法即可开始，或前往{" "}
          <button type="button" className="underline font-medium text-foreground" onClick={() => navigate("trends")}>
            灵感与热点
          </button>{" "}
          挑选。
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((item) => (
            <Card
              key={item.id}
              onClick={() => navigate(`chat/${encodeURIComponent(item.id)}?stage=${item.stage}`)}
              className="group flex cursor-pointer flex-col overflow-hidden transition-all hover:border-foreground/30 hover:shadow-md"
            >
              <div className="relative h-44 w-full bg-muted overflow-hidden">
                {item.cover_url ? (
                  <img
                    src={item.cover_url}
                    alt={item.title}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover transition-transform group-hover:scale-[1.02]"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center text-xs font-medium text-muted-foreground">
                    {item.attributes.art_style || "待生成画面"}
                  </div>
                )}
                <Badge
                  variant={item.action_needed ? "default" : "secondary"}
                  className="absolute left-2.5 top-2.5 shadow-sm"
                >
                  第 {STEP_NUM[item.stage]} 步 · {item.stage_label}
                </Badge>
              </div>
              <CardHeader className="pb-2.5">
                <CardTitle className="line-clamp-1">{item.title}</CardTitle>
                <CardDescription className="line-clamp-2">
                  {item.subtitle || "点击查看规划详情与属性设定"}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex-1 pb-3">
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="outline">{item.attributes.category}</Badge>
                  <Badge variant="secondary">{item.attributes.art_style}</Badge>
                  <Badge variant="secondary">{stacks[item.attributes.render_stack] || item.attributes.render_stack}</Badge>
                </div>
              </CardContent>
              <CardFooter className="justify-between border-t pt-3 text-xs">
                <span className="text-muted-foreground">
                  V{item.version}
                  {item.verified ? " · 已验签包" : ""}
                </span>
                <span className="font-medium text-foreground group-hover:underline">
                  {actionLabel(item)}
                </span>
              </CardFooter>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
