import React, { useEffect, useState } from "react";
import { ArrowLeft, Play, Search } from "lucide-react";
import type { WpSummary } from "@/lib/client";
import { buildHash } from "@/lib/router";
import { usePipelineListQuery } from "@/lib/query";
import { notify } from "@/lib/stores/ui";
import { humanBytes } from "@/lib/helpers";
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
import { DialogModal } from "@/components/ui/overlays";

export function CatalogView({
  navigate,
}: {
  /** Receives buildHash(...) output (with "#"). */
  navigate: (hash: string) => void;
}) {
  const listQuery = usePipelineListQuery();
  const items: WpSummary[] = (listQuery.data?.items || []).filter((x) => x.stage === "archived");
  const [aspect, setAspect] = useState<string>("all");
  const [search, setSearch] = useState<string>("");
  const [simTarget, setSimTarget] = useState<WpSummary | null>(null);

  useEffect(() => {
    if (listQuery.error) notify((listQuery.error as Error).message);
  }, [listQuery.error]);

  const q = search.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (aspect !== "all" && !(item.supported_aspects || []).includes(aspect)) return false;
    if (!q) return true;
    return [item.title, item.subtitle, item.id, ...(item.tags || []), ...(item.supported_aspects || [])]
      .join(" ")
      .toLowerCase()
      .includes(q);
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">成品壁纸库</h1>
          <p className="text-sm text-muted-foreground mt-1">
            已完成自动实测并确认标签与适配画面比例的正式壁纸资产（共 {items.length} 款）。
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={() => navigate(buildHash({ section: "pipeline" }))}>
          <ArrowLeft className="h-4 w-4" /> 返回在研壁纸库
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={aspect} onValueChange={setAspect}>
          <TabsList>
            <TabsTrigger value="all">全部比例</TabsTrigger>
            <TabsTrigger value="9:20">9:20 全面屏</TabsTrigger>
            <TabsTrigger value="9:16">9:16 竖屏</TabsTrigger>
            <TabsTrigger value="1:1">1:1 折叠方屏</TabsTrigger>
            <TabsTrigger value="16:9">16:9 横屏</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="relative w-64">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="检索名称或 #标签…"
            className="pl-8"
          />
        </div>
      </div>

      {filtered.length === 0 ? (
        <Card className="p-10 text-center text-sm text-muted-foreground">没有匹配的已定稿成品。</Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((item) => (
            <Card key={item.id} className="flex flex-col overflow-hidden">
              <button
                type="button"
                onClick={() => navigate(buildHash({ section: "chat", subId: item.id, query: { stage: "archived" } }))}
                className="relative h-44 w-full bg-muted overflow-hidden text-left"
              >
                {item.cover_url ? (
                  <img src={item.cover_url} alt={item.title} loading="lazy" className="h-full w-full object-cover" />
                ) : (
                  <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                    {item.title}
                  </div>
                )}
                <Badge className="absolute left-2.5 top-2.5 bg-black/75 text-white border-0">
                  已定稿 · {humanBytes(item.size_bytes) || "WWPK v2"}
                </Badge>
              </button>
              <CardHeader className="pb-2.5">
                <CardTitle className="line-clamp-1">
                  <a href={buildHash({ section: "chat", subId: item.id, query: { stage: "archived" } })} className="hover:underline">
                    {item.title}
                  </a>
                </CardTitle>
                <CardDescription className="line-clamp-2">{item.subtitle}</CardDescription>
              </CardHeader>
              <CardContent className="flex-1 pb-3">
                <div className="flex flex-wrap gap-1.5">
                  {(item.supported_aspects || []).map((a) => (
                    <Badge key={a} variant="success">
                      {a}
                    </Badge>
                  ))}
                  {(item.tags || []).slice(0, 4).map((t) => (
                    <Badge key={t} variant="secondary">
                      #{t}
                    </Badge>
                  ))}
                </div>
              </CardContent>
              <CardFooter className="justify-between border-t pt-3">
                {item.preview_url ? (
                  <Button size="sm" variant="outline" onClick={() => setSimTarget(item)}>
                    <Play className="h-3.5 w-3.5" /> 桌面模拟器
                  </Button>
                ) : (
                  <span className="text-xs text-muted-foreground">原生渲染包</span>
                )}
                <Button size="sm" variant="ghost" onClick={() => navigate(buildHash({ section: "chat", subId: item.id, query: { stage: "archived" } }))}>
                  标签与素材 →
                </Button>
              </CardFooter>
            </Card>
          ))}
        </div>
      )}

      <DialogModal
        open={Boolean(simTarget)}
        onOpenChange={(o) => !o && setSimTarget(null)}
        title={simTarget ? `${simTarget.title} · 桌面模拟器` : "桌面模拟器"}
        wide
      >
        {simTarget?.preview_url ? (
          <iframe
            title="桌面模拟器"
            src={simTarget.preview_url}
            className="h-[78vh] w-full rounded-lg border bg-zinc-950 pl-sim-frame"
          />
        ) : null}
      </DialogModal>
    </div>
  );
}
