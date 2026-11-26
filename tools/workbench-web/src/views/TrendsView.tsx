import React, { useEffect, useState } from "react";
import { ArrowLeft, ArrowUpRight, ChevronDown, Flame, Plus, RefreshCw, Sparkles } from "lucide-react";
import { studioGet, studioPost } from "@/lib/client";
import { shortDate } from "@/lib/helpers";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  Checkbox,
  Input,
  NativeSelect,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@/components/ui/primitives";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/overlays";

const CATEGORIES = ["全部领域", "艺术", "动画", "电竞", "运动"];

export function TrendsView({
  trendId,
  navigate,
  notify,
  refreshTick,
}: {
  trendId: string;
  navigate: (hash: string) => void;
  notify: (msg: string) => void;
  refreshTick: number;
}) {
  const [feed, setFeed] = useState<any>(null);
  const [tab, setTab] = useState<string>("current");
  const [category, setCategory] = useState<string>("全部领域");
  const [ideaText, setIdeaText] = useState("");
  const [busyKey, setBusyKey] = useState<string>("");
  const [cfgOpen, setCfgOpen] = useState(false);

  const load = async () => {
    const data = await studioGet("trends/list");
    setFeed(data);
  };

  useEffect(() => {
    load().catch((e) => notify(e.message));
  }, [refreshTick]);

  if (!feed) {
    return <p className="text-sm text-muted-foreground">正在加载热点数据…</p>;
  }

  const belongs = (row: any, key: string) => {
    if (key === "current") return row.current && row.status === "new";
    if (key === "archive") return !row.current && row.status === "new";
    return row.status === key;
  };

  const handleAction = async (act: "adopt" | "ignore" | "restore", row: any) => {
    setBusyKey(row.id);
    try {
      const res = await studioPost(`trends/${act}`, {
        id: row.id,
        revision: row.decision_revision,
      });
      if (act === "adopt") {
        notify("已选为选题并启动自动规划");
        navigate(`pipeline/${encodeURIComponent(res.topic_id)}`);
      } else {
        notify(act === "ignore" ? "已移入忽略列表" : "已恢复到待筛选");
        await load();
      }
    } catch (err: any) {
      notify(err.message);
    } finally {
      setBusyKey("");
    }
  };

  const handleDirectCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ideaText.trim() || busyKey) return;
    setBusyKey("@create");
    try {
      const created = await studioPost("pipeline/create", { idea: ideaText.trim() });
      setIdeaText("");
      notify("已立项并生成初始规划");
      navigate(`pipeline/${encodeURIComponent(created.id)}`);
    } catch (err: any) {
      notify(err.message);
    } finally {
      setBusyKey("");
    }
  };

  if (trendId) {
    const row = feed.items.find((r: any) => r.id === trendId);
    if (!row) {
      return (
        <Card className="p-6">
          <p className="text-sm text-muted-foreground">未找到该热点条目。</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => navigate("trends")}>
            返回灵感与热点
          </Button>
        </Card>
      );
    }
    return (
      <div className="space-y-5">
        <Button variant="ghost" size="sm" onClick={() => navigate("trends")}>
          <ArrowLeft className="h-4 w-4" /> 返回灵感与热点
        </Button>
        <Card className="overflow-hidden">
          <div className="grid md:grid-cols-[360px_1fr]">
            <div className="bg-muted flex items-center justify-center min-h-[240px]">
              {row.thumbnail ? (
                <img src={row.thumbnail} alt={row.title} referrerPolicy="no-referrer" className="h-full w-full object-cover" />
              ) : (
                <span className="text-xs text-muted-foreground">{row.category}</span>
              )}
            </div>
            <div className="p-6 space-y-4">
              <div className="flex items-center gap-2">
                <Badge>{row.category}</Badge>
                <span className="text-xs text-muted-foreground">{row.source}</span>
              </div>
              <div>
                <h1 className="text-2xl font-semibold tracking-tight">{row.title}</h1>
                <p className="text-xs text-muted-foreground mt-1">
                  {row.author} · {row.date_label} {row.date}
                </p>
              </div>
              <div className="rounded-lg bg-muted/60 p-3.5 space-y-1">
                <div className="text-sm font-semibold">{row.metric}</div>
                <p className="text-xs text-muted-foreground">{row.evidence}</p>
              </div>
              <div className="rounded-lg border p-3.5 space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Sparkles className="h-3.5 w-3.5" /> AI 创意提案
                </div>
                <p className="text-sm leading-relaxed">{row.idea || "可直接选为选题，在流水线内自动生成完整规划。"}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                {row.status === "adopted" ? (
                  <Button onClick={() => navigate(`pipeline/${encodeURIComponent(row.topic_id)}`)}>
                    进入壁纸流水线 →
                  </Button>
                ) : (
                  <Button data-act="adopt" disabled={busyKey === row.id} onClick={() => handleAction("adopt", row)}>
                    选为选题立项
                  </Button>
                )}
                {row.url ? (
                  <Button variant="outline" asChild>
                    <a href={row.url} target="_blank" rel="noreferrer">
                      查看原作或赛事 <ArrowUpRight className="h-3.5 w-3.5" />
                    </a>
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </Card>
      </div>
    );
  }

  const countTab = (k: string) => feed.items.filter((r: any) => belongs(r, k)).length;
  const rows = feed.items.filter(
    (r: any) => belongs(r, tab) && (category === "全部领域" || r.category === category)
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">灵感与热点</h1>
          <p className="text-sm text-muted-foreground mt-1">
            {feed.last_success ? `最近采集 ${shortDate(feed.last_success)}` : "等待首次采集"}
            {feed.last_ai_success ? ` · AI 提案 ${shortDate(feed.last_ai_success)}` : ""}
          </p>
        </div>
        {feed.demo ? (
          <Badge variant="outline">演示快照</Badge>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={feed.refreshing || busyKey === "@refresh"}
            onClick={async () => {
              setBusyKey("@refresh");
              try {
                await studioPost("trends/refresh", {});
                await load();
              } catch (e: any) {
                notify(e.message);
              } finally {
                setBusyKey("");
              }
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {feed.refreshing ? "采集中…" : "刷新热点推荐"}
          </Button>
        )}
      </div>

      <Card>
        <CardContent className="p-4">
          <form onSubmit={handleDirectCreate} className="flex flex-wrap items-center gap-2.5">
            <Flame className="h-4 w-4 text-muted-foreground shrink-0" />
            <Input
              value={ideaText}
              onChange={(e) => setIdeaText(e.target.value)}
              placeholder="直接用我的想法立项（可顺手贴 B 站 / 小红书参考链接），AI 自动起草规划与属性…"
              className="flex-1 min-w-[260px]"
            />
            <Button type="submit" disabled={!ideaText.trim() || busyKey === "@create"}>
              <Plus className="h-4 w-4" /> 立即立项
            </Button>
          </form>
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="current">待筛选 ({countTab("current")})</TabsTrigger>
            <TabsTrigger value="adopted">已立项 ({countTab("adopted")})</TabsTrigger>
            <TabsTrigger value="ignored">已忽略 ({countTab("ignored")})</TabsTrigger>
            <TabsTrigger value="archive">往期归档 ({countTab("archive")})</TabsTrigger>
          </TabsList>
        </Tabs>
        <NativeSelect value={category} onChange={(e) => setCategory(e.target.value)} aria-label="领域筛选">
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </NativeSelect>
      </div>

      {rows.length === 0 ? (
        <Card className="p-10 text-center text-sm text-muted-foreground">当前筛选下没有推荐条目。</Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {rows.map((row: any) => (
            <Card key={row.id} className="flex flex-col overflow-hidden">
              <button
                type="button"
                onClick={() => navigate(`trends/${encodeURIComponent(row.id)}`)}
                className="h-44 w-full bg-muted overflow-hidden text-left"
              >
                {row.thumbnail ? (
                  <img
                    src={row.thumbnail}
                    alt={row.title}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover transition-transform hover:scale-[1.02]"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                    {row.category}
                  </div>
                )}
              </button>
              <CardHeader className="pb-2.5">
                <div className="flex items-center justify-between gap-2">
                  <Badge variant="secondary">{row.category}</Badge>
                  <span className="text-[11px] text-muted-foreground">{row.source.split(" · ")[0]}</span>
                </div>
                <CardTitle className="mt-2 line-clamp-1">
                  <a href={`#trends/${encodeURIComponent(row.id)}`} className="hover:underline">
                    {row.title}
                  </a>
                </CardTitle>
                <CardDescription>{row.metric}</CardDescription>
              </CardHeader>
              <CardContent className="flex-1 pb-3">
                <p className="text-xs text-muted-foreground line-clamp-3 leading-relaxed">
                  {row.idea || "可直接选为选题自动生成壁纸规划。"}
                </p>
              </CardContent>
              <CardFooter className="gap-2 border-t pt-3">
                {row.status === "adopted" ? (
                  <Button
                    size="sm"
                    className="flex-1"
                    onClick={() => navigate(`pipeline/${encodeURIComponent(row.topic_id)}`)}
                  >
                    进入流水线 →
                  </Button>
                ) : row.status === "ignored" ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busyKey === row.id}
                    onClick={() => handleAction("restore", row)}
                  >
                    恢复推荐
                  </Button>
                ) : (
                  <>
                    <Button
                      size="sm"
                      data-act="adopt"
                      className="flex-1"
                      disabled={busyKey === row.id}
                      onClick={() => handleAction("adopt", row)}
                    >
                      选为选题立项
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busyKey === row.id}
                      onClick={() => handleAction("ignore", row)}
                    >
                      忽略
                    </Button>
                  </>
                )}
              </CardFooter>
            </Card>
          ))}
        </div>
      )}

      <Collapsible open={cfgOpen} onOpenChange={setCfgOpen}>
        <Card>
          <CollapsibleTrigger asChild>
            <button type="button" className="flex w-full items-center justify-between p-4 text-sm font-medium">
              <span>采集来源与 AI 策划引擎设置</span>
              <ChevronDown className={`h-4 w-4 transition-transform ${cfgOpen ? "rotate-180" : ""}`} />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="border-t p-4">
              <TrendSettingsForm feed={feed} onSaved={load} notify={notify} />
            </div>
          </CollapsibleContent>
        </Card>
      </Collapsible>
    </div>
  );
}

function TrendSettingsForm({
  feed,
  onSaved,
  notify,
}: {
  feed: any;
  onSaved: () => Promise<void>;
  notify: (msg: string) => void;
}) {
  const [sources, setSources] = useState<string[]>(feed.settings.sources);
  const [daily, setDaily] = useState<boolean>(feed.settings.daily);
  const [hour, setHour] = useState<number>(feed.settings.hour);
  const [limit, setLimit] = useState<number>(feed.settings.limit);
  const [ai, setAi] = useState<string>(feed.settings.ai);
  const [saving, setSaving] = useState(false);

  const toggleSource = (key: string) => {
    setSources((prev) =>
      prev.includes(key) ? (prev.length > 1 ? prev.filter((x) => x !== key) : prev) : [...prev, key]
    );
  };

  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        try {
          await studioPost("trends/settings", {
            revision: feed.settings_revision,
            sources,
            daily,
            hour,
            limit,
            ai,
          });
          notify("设置已保存");
          await onSaved();
        } catch (err: any) {
          notify(err.message);
        } finally {
          setSaving(false);
        }
      }}
    >
      <div className="flex flex-wrap gap-4">
        {Object.entries(feed.available_sources as Record<string, string>).map(([key, label]) => (
          <label key={key} className="flex items-center gap-2 text-xs cursor-pointer">
            <Checkbox checked={sources.includes(key)} onCheckedChange={() => toggleSource(key)} />
            <span>{label}</span>
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs cursor-pointer">
          <Checkbox checked={daily} onCheckedChange={(v) => setDaily(Boolean(v))} />
          <span>每日自动更新</span>
        </label>
        <NativeSelect value={hour} onChange={(e) => setHour(Number(e.target.value))}>
          {Array.from({ length: 24 }, (_, i) => (
            <option key={i} value={i}>
              {String(i).padStart(2, "0")}:00
            </option>
          ))}
        </NativeSelect>
        <Input
          type="number"
          min={1}
          max={5}
          value={limit}
          onChange={(e) => setLimit(Number(e.target.value))}
          className="w-20"
        />
        <NativeSelect value={ai} onChange={(e) => setAi(e.target.value)}>
          <option value="codex">本机 Codex CLI</option>
          <option value="ollama">本机 Ollama</option>
          <option value="off">关闭外部 AI</option>
        </NativeSelect>
        <Button type="submit" size="sm" disabled={saving}>
          保存设置
        </Button>
      </div>
    </form>
  );
}
