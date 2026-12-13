import React, { useEffect, useState } from "react";
import {
  ArrowLeft,
  BookOpen,
  FileCode2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
} from "lucide-react";
import { buildHash } from "@/lib/router";
import { postJson, queryKeys, useEvolutionQuery, useSkillOneQuery, useSkillsListQuery } from "@/lib/query";
import { notify } from "@/lib/stores/ui";
import { useQueryClient } from "@tanstack/react-query";
import { cn, shortTime } from "@/lib/helpers";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  NativeSelect,
  Switch,
  Textarea,
} from "@/components/ui/primitives";
import { DialogModal } from "@/components/ui/overlays";

const SCOPES: Record<string, string> = {
  project: "当前项目",
  codex: "个人 · Codex",
  agents: "个人 · Agents",
  system: "系统内置",
  plugin: "插件缓存",
};

const STAGE_BADGES: Record<string, string> = {
  planning: "① 规划",
  concept: "② 概念图",
  implementation: "③ 代码实施",
};

interface EvoRule {
  id: string;
  code: string;
  title: string;
  scopes: string[];
  playbook: string;
  tags: string[];
  anti_pattern: string;
  rule: string;
  recipe: string;
  source_wallpaper: string;
  source_quote: string;
  enabled: boolean;
  hits: number;
  created_at: string;
}

interface EvoPayload {
  skill_id: string;
  skill_dir: string;
  playbooks: { id: string; label: string; file: string }[];
  rules: EvoRule[];
  events: {
    id: string;
    at: string;
    action: string;
    code: string;
    title: string;
    playbook: string;
    wallpaper_id: string;
    quote: string;
  }[];
  stats: { total_rules: number; enabled_rules: number; total_hits: number };
}

export function SkillsView({
  skillId,
  navigate,
}: {
  skillId: string;
  /** Receives buildHash(...) output (with "#"). */
  navigate: (hash: string) => void;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<"evolution" | "skills">("evolution");
  const evolutionQuery = useEvolutionQuery<EvoPayload>();
  const skillsQuery = useSkillsListQuery();
  const evo: EvoPayload | null = evolutionQuery.data ?? null;
  const rows: any[] = skillsQuery.data ?? [];
  const [scope, setScope] = useState<string>("project");
  const [search, setSearch] = useState<string>("");

  // Skill file editor state
  const [detail, setDetail] = useState<any>(null);
  const [activeFile, setActiveFile] = useState<string>("SKILL.md");
  const [name, setName] = useState<string>("");
  const [body, setBody] = useState<string>("");
  const [refBodies, setRefBodies] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // Distill / Edit modals
  const [distillOpen, setDistillOpen] = useState(false);
  const [distillText, setDistillText] = useState("");
  const [distillScope, setDistillScope] = useState("implementation");
  const [distilling, setDistilling] = useState(false);

  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [editRule, setEditRule] = useState<{
    id: string;
    title: string;
    playbook: string;
    scopes: string[];
    anti_pattern: string;
    rule: string;
    recipe: string;
    tags: string;
  }>({
    id: "",
    title: "",
    playbook: "layered-motion-and-scroll",
    scopes: ["planning", "implementation"],
    anti_pattern: "",
    rule: "",
    recipe: "",
    tags: "",
  });

  const skillOneQuery = useSkillOneQuery(skillId || "");

  // "new" keeps the local initial form; existing skills refill the editor
  // whenever the skillOne data ref changes (incl. top-bar refresh), matching
  // the legacy repaint-on-refresh semantics (plan §4.1).
  useEffect(() => {
    if (!skillId) return;
    if (skillId === "new") {
      const init = {
        scope: "project",
        name: "",
        editable: true,
        revision: null,
        references: [],
        body: "---\nname: my-skill\ndescription: 说明适用的任务\n---\n\n",
      };
      setDetail(init);
      setActiveFile("SKILL.md");
      setName(init.name);
      setBody(init.body);
      setRefBodies({});
      return;
    }
    if (skillOneQuery.error) {
      notify((skillOneQuery.error as Error).message);
      return;
    }
    const d = skillOneQuery.data;
    if (!d) return;
    setDetail(d);
    setActiveFile("SKILL.md");
    setName(d.name);
    setBody(d.body || "");
    const rb: Record<string, string> = {};
    for (const r of d.references || []) {
      rb[r.rel] = r.body;
    }
    setRefBodies(rb);
  }, [skillId, skillOneQuery.data, skillOneQuery.error]);

  // Detail editor for a single Skill (SKILL.md + references/*.md)
  if (skillId) {
    if (!detail) return <p className="text-sm text-muted-foreground">正在加载技能详情…</p>;
    const fresh = skillId === "new";
    const refs: { name: string; rel: string; body: string }[] = detail.references || [];
    const currentText = activeFile === "SKILL.md" ? body : refBodies[activeFile] ?? "";

    return (
      <div className="space-y-5">
        <Button variant="ghost" size="sm" onClick={() => navigate(buildHash({ section: "skills" }))}>
          <ArrowLeft className="h-4 w-4" /> 返回技能与自进化中心
        </Button>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <h1 className="text-2xl font-semibold tracking-tight">{fresh ? "新建项目技能" : detail.name}</h1>
            <Badge variant="outline">{SCOPES[detail.scope] || detail.scope}</Badge>
          </div>
          {detail.path ? <code className="text-xs text-muted-foreground">{detail.path}</code> : null}
        </div>
        {detail.description ? <p className="text-sm text-muted-foreground">{detail.description}</p> : null}

        {!fresh && refs.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 border-b pb-2">
            <Button
              size="xs"
              variant={activeFile === "SKILL.md" ? "default" : "outline"}
              onClick={() => setActiveFile("SKILL.md")}
            >
              <FileCode2 className="h-3.5 w-3.5" /> SKILL.md（总纲）
            </Button>
            {refs.map((r) => (
              <Button
                key={r.rel}
                size="xs"
                variant={activeFile === r.rel ? "default" : "outline"}
                onClick={() => setActiveFile(r.rel)}
              >
                <BookOpen className="h-3.5 w-3.5" /> {r.rel}
              </Button>
            ))}
          </div>
        ) : null}

        <Card>
          <CardContent className="p-5">
            {detail.editable ? (
              <form
                className="space-y-4"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setSaving(true);
                  try {
                    if (activeFile === "SKILL.md") {
                      const saved = await postJson("skills/save", {
                        name,
                        body,
                        revision: detail.revision,
                      });
                      notify("SKILL.md 已保存");
                      await queryClient.refetchQueries({ queryKey: queryKeys.skillOne(saved.id) }).catch(() => {});
                      await queryClient.invalidateQueries({ queryKey: queryKeys.skillsList });
                      navigate(buildHash({ section: "skills", subId: saved.id }));
                    } else {
                      await postJson("skills/save-reference", {
                        name,
                        rel: activeFile,
                        body: refBodies[activeFile] || "",
                      });
                      await queryClient.invalidateQueries({ queryKey: queryKeys.skillOne(skillId) });
                      notify(`子手册 ${activeFile} 已保存`);
                    }
                  } catch (err: any) {
                    notify(err.message);
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                {fresh || activeFile === "SKILL.md" ? (
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium">技能目录名称</label>
                    <Input value={name} readOnly={!fresh} required onChange={(e) => setName(e.target.value)} />
                  </div>
                ) : null}
                <div className="space-y-1.5">
                  <label className="text-xs font-medium">{activeFile} 内容</label>
                  <Textarea
                    rows={20}
                    value={currentText}
                    onChange={(e) => {
                      if (activeFile === "SKILL.md") setBody(e.target.value);
                      else setRefBodies({ ...refBodies, [activeFile]: e.target.value });
                    }}
                    className="font-mono text-xs leading-relaxed"
                  />
                </div>
                <Button type="submit" disabled={saving}>
                  保存项目技能
                </Button>
              </form>
            ) : (
              <pre className="whitespace-pre-wrap text-xs font-mono leading-relaxed text-muted-foreground">
                {currentText}
              </pre>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  const shownSkills = rows.filter(
    (r) =>
      (!scope || r.scope === scope) &&
      `${r.name} ${r.description}`.toLowerCase().includes(search.trim().toLowerCase())
  );

  const openNewRuleModal = (existing?: EvoRule) => {
    if (existing) {
      setEditRule({
        id: existing.id,
        title: existing.title,
        playbook: existing.playbook,
        scopes: existing.scopes,
        anti_pattern: existing.anti_pattern,
        rule: existing.rule,
        recipe: existing.recipe,
        tags: (existing.tags || []).join(", "),
      });
    } else {
      setEditRule({
        id: "",
        title: "",
        playbook: "layered-motion-and-scroll",
        scopes: ["planning", "implementation"],
        anti_pattern: "",
        rule: "",
        recipe: "",
        tags: "",
      });
    }
    setRuleModalOpen(true);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">技能与自进化中心</h1>
          <p className="text-sm text-muted-foreground mt-1">
            每次在侧边对话纠偏 AI 时，共性审美与动效准则会自动提炼沉淀至{" "}
            <code className="rounded bg-muted px-1.5 py-0.5 text-xs">.agents/skills/worldwallpaper-evolution/</code>{" "}
            并在后续立项、生图与编码时自动挂载。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => setDistillOpen(true)}>
            <Sparkles className="h-4 w-4 text-emerald-600" /> AI 提炼新经验
          </Button>
          <Button size="sm" variant="outline" onClick={() => openNewRuleModal()}>
            <Plus className="h-4 w-4" /> 手动录入准则
          </Button>
          <Button size="sm" onClick={() => navigate(buildHash({ section: "skills", subId: "new" }))}>
            <Plus className="h-4 w-4" /> 新建项目技能
          </Button>
        </div>
      </div>

      {/* Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant={tab === "evolution" ? "default" : "outline"}
            onClick={() => setTab("evolution")}
          >
            🧬 自进化经验库 ({evo?.stats.enabled_rules ?? 0}/{evo?.stats.total_rules ?? 0})
          </Button>
          <Button
            size="sm"
            variant={tab === "skills" ? "default" : "outline"}
            onClick={() => setTab("skills")}
          >
            📄 Skill 源码文件 ({rows.filter((r) => r.scope === "project").length} 个项目技能)
          </Button>
        </div>
        {evo ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>累计自动命中注入 <strong className="text-foreground">{evo.stats.total_hits}</strong> 次</span>
            <span>·</span>
            <button
              type="button"
              onClick={() => navigate(buildHash({ section: "skills", subId: evo.skill_id }))}
              className="font-medium text-primary hover:underline"
            >
              直接查看/编辑 worldwallpaper-evolution/SKILL.md →
            </button>
          </div>
        ) : null}
      </div>

      {tab === "evolution" ? (
        <div className="grid gap-6 xl:grid-cols-[1fr_340px]">
          <div className="space-y-3.5">
            {(evo?.rules || []).map((r) => {
              const pbLabel = evo?.playbooks.find((p) => p.id === r.playbook)?.file || `references/${r.playbook}.md`;
              return (
                <Card key={r.id} className={cn(!r.enabled && "opacity-60")}>
                  <CardHeader className="pb-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant={r.enabled ? "success" : "secondary"}>{r.code}</Badge>
                          <CardTitle className="text-base">{r.title}</CardTitle>
                          {r.scopes.map((sc) => (
                            <Badge key={sc} variant="outline" className="text-[10px]">
                              {STAGE_BADGES[sc] || sc}
                            </Badge>
                          ))}
                        </div>
                        <CardDescription className="flex flex-wrap items-center gap-2 text-xs">
                          <button
                            type="button"
                            onClick={() => evo && navigate(buildHash({ section: "skills", subId: evo.skill_id }))}
                            className="font-mono hover:underline"
                          >
                            {pbLabel}
                          </button>
                          <span>·</span>
                          <span>来源：{r.source_wallpaper}</span>
                          <span>·</span>
                          <span>已自动注入 {r.hits} 次</span>
                        </CardDescription>
                      </div>
                      <div className="flex items-center gap-2">
                        <Switch
                          checked={r.enabled}
                          onCheckedChange={async (checked) => {
                            try {
                              const next = await postJson<EvoPayload>("evolution/toggle", {
                                id: r.id,
                                enabled: checked,
                              });
                              queryClient.setQueryData(queryKeys.evolution, next);
                              void queryClient.invalidateQueries({ queryKey: queryKeys.skillsList });
                              notify(checked ? `已启用 ${r.code} 并同步写入 SKILL.md` : `已停用 ${r.code} 并更新 SKILL.md`);
                            } catch (e: any) {
                              notify(e.message);
                            }
                          }}
                        />
                        <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => openNewRuleModal(r)} title="编辑准则">
                          <Pencil className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7 text-muted-foreground hover:text-destructive"
                          title="移除该准则"
                          onClick={async () => {
                            try {
                              const next = await postJson<EvoPayload>("evolution/delete", { id: r.id });
                              queryClient.setQueryData(queryKeys.evolution, next);
                              void queryClient.invalidateQueries({ queryKey: queryKeys.skillsList });
                              notify(`已从 Skill 移除 ${r.code}`);
                            } catch (e: any) {
                              notify(e.message);
                            }
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-2 text-xs leading-relaxed">
                    {r.anti_pattern ? (
                      <div className="rounded-md bg-destructive/5 border border-destructive/20 px-3 py-1.5 text-muted-foreground">
                        <strong className="text-destructive font-medium">避免反模式：</strong>
                        {r.anti_pattern}
                      </div>
                    ) : null}
                    <div>
                      <strong className="font-semibold text-foreground">核心准则：</strong>
                      <span className="text-foreground/90">{r.rule}</span>
                    </div>
                    {r.recipe ? (
                      <div className="text-muted-foreground">
                        <strong className="font-medium text-foreground">落地配方：</strong>
                        {r.recipe}
                      </div>
                    ) : null}
                    {r.source_quote ? (
                      <p className="pt-0.5 text-[11px] italic text-muted-foreground">
                        原话触发：“{r.source_quote}”
                      </p>
                    ) : null}
                  </CardContent>
                </Card>
              );
            })}
          </div>

          {/* Right Column: Sub-Playbooks & Evolution Timeline */}
          <div className="space-y-4">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-sm">模块化 Skill 子手册架构</CardTitle>
                <CardDescription>按题材与阶段按需注入，防止单文件膨胀</CardDescription>
              </CardHeader>
              <CardContent className="space-y-2">
                {(evo?.playbooks || []).map((pb) => (
                  <button
                    key={pb.id}
                    type="button"
                    onClick={() => evo && navigate(buildHash({ section: "skills", subId: evo.skill_id }))}
                    className="w-full rounded-lg border bg-muted/30 px-3 py-2 text-left transition-colors hover:border-foreground/30"
                  >
                    <div className="text-xs font-medium">{pb.label}</div>
                    <div className="font-mono text-[11px] text-muted-foreground">{pb.file}</div>
                  </button>
                ))}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-sm">最近自动沉淀记录</CardTitle>
                <CardDescription>来自侧边栏 AI 对话纠偏的实时归档</CardDescription>
              </CardHeader>
              <CardContent>
                {evo?.events?.length ? (
                  <ul className="space-y-2.5 text-xs">
                    {evo.events.slice(0, 8).map((ev) => (
                      <li key={ev.id} className="border-b pb-2 last:border-b-0 last:pb-0 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">
                            {ev.code} · {ev.title}
                          </span>
                          <time className="text-[10px] text-muted-foreground">{shortTime(ev.at)}</time>
                        </div>
                        <p className="text-[11px] text-muted-foreground line-clamp-2">
                          [{ev.wallpaper_id}] “{ev.quote}”
                        </p>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    已预置 5 条历史会话回填准则。接下来你在任意壁纸右侧对话框发送纠偏指令时，新提炼的准则将实时出现在这里。
                  </p>
                )}
              </CardContent>
            </Card>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-72">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索技能名称或用途…"
                className="pl-8"
              />
            </div>
            <NativeSelect value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="">全部来源</option>
              {Object.entries(SCOPES).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </NativeSelect>
          </div>

          <div className="grid gap-3">
            {shownSkills.map((r) => (
              <Card
                key={r.id}
                className="cursor-pointer transition-colors hover:border-foreground/30"
                onClick={() => navigate(buildHash({ section: "skills", subId: r.id }))}
              >
                <CardHeader className="p-4">
                  <div className="flex items-center justify-between gap-3">
                    <CardTitle className="text-sm">{r.name}</CardTitle>
                    <Badge variant="outline">{SCOPES[r.scope] || r.scope}</Badge>
                  </div>
                  {r.description ? <CardDescription className="mt-1">{r.description}</CardDescription> : null}
                </CardHeader>
              </Card>
            ))}
          </div>
        </div>
      )}

      {/* AI Distill Modal */}
      <DialogModal
        open={distillOpen}
        onOpenChange={setDistillOpen}
        title="从问题描述一键提炼 Skill 进化准则"
      >
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!distillText.trim()) return;
            setDistilling(true);
            try {
              const res = await postJson<EvoPayload & { badge: any }>("evolution/distill", {
                text: distillText.trim(),
                scope: distillScope,
              });
              queryClient.setQueryData(queryKeys.evolution, res);
              void queryClient.invalidateQueries({ queryKey: queryKeys.skillsList });
              setDistillText("");
              setDistillOpen(false);
              notify(`已提炼并写入 Skill：${res.badge.code} · ${res.badge.title}`);
            } catch (err: any) {
              notify(err.message);
            } finally {
              setDistilling(false);
            }
          }}
        >
          <div className="space-y-1.5">
            <label className="text-xs font-medium">主要适用阶段</label>
            <NativeSelect value={distillScope} onChange={(e) => setDistillScope(e.target.value)} className="w-full">
              <option value="implementation">③ 代码实施与动效视差</option>
              <option value="concept">② 概念图与美术构图</option>
              <option value="planning">① 规划与属性选型</option>
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-medium">粘贴你不满意的现象或希望 AI 记住的经验</label>
            <Textarea
              rows={4}
              required
              value={distillText}
              onChange={(e) => setDistillText(e.target.value)}
              placeholder="例如：2D 插画不要只做整张底图轻微晃动，应该把云或水拆成几层带阴影的切层交错移动…"
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setDistillOpen(false)}>
              取消
            </Button>
            <Button type="submit" size="sm" disabled={distilling || !distillText.trim()}>
              {distilling ? "正在提炼写入 Skill…" : "提炼并写入 Skill"}
            </Button>
          </div>
        </form>
      </DialogModal>

      {/* Manual Create / Edit Rule Modal */}
      <DialogModal
        open={ruleModalOpen}
        onOpenChange={setRuleModalOpen}
        title={editRule.id ? "编辑自进化准则" : "手动新增自进化准则"}
      >
        <form
          className="space-y-3.5"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const next = await postJson<EvoPayload>("evolution/save-rule", {
                ...editRule,
                tags: editRule.tags
                  .split(/[,，\s]+/)
                  .map((s) => s.trim())
                  .filter(Boolean),
              });
              queryClient.setQueryData(queryKeys.evolution, next);
              void queryClient.invalidateQueries({ queryKey: queryKeys.skillsList });
              setRuleModalOpen(false);
              notify("准则已保存并同步至 .agents/skills/worldwallpaper-evolution/");
            } catch (err: any) {
              notify(err.message);
            }
          }}
        >
          <div className="space-y-1">
            <label className="text-xs font-medium">准则标题</label>
            <Input
              required
              value={editRule.title}
              onChange={(e) => setEditRule({ ...editRule, title: e.target.value })}
              placeholder="例如：水面与云海多层纸艺交错视差"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="text-xs font-medium">归属子手册 (references/*.md)</label>
              <NativeSelect
                value={editRule.playbook}
                onChange={(e) => setEditRule({ ...editRule, playbook: e.target.value })}
                className="w-full"
              >
                {(evo?.playbooks || []).map((pb) => (
                  <option key={pb.id} value={pb.id}>
                    {pb.label}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium">生效阶段</label>
              <div className="flex flex-wrap gap-1.5 pt-1">
                {(["planning", "concept", "implementation"] as const).map((sc) => {
                  const on = editRule.scopes.includes(sc);
                  return (
                    <Button
                      key={sc}
                      type="button"
                      size="xs"
                      variant={on ? "default" : "outline"}
                      onClick={() => {
                        const nextScopes = on
                          ? editRule.scopes.filter((x) => x !== sc)
                          : [...editRule.scopes, sc];
                        setEditRule({ ...editRule, scopes: nextScopes.length ? nextScopes : [sc] });
                      }}
                    >
                      {STAGE_BADGES[sc]}
                    </Button>
                  );
                })}
              </div>
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">避免的反模式（可选）</label>
            <Input
              value={editRule.anti_pattern}
              onChange={(e) => setEditRule({ ...editRule, anti_pattern: e.target.value })}
              placeholder="AI 过去容易犯的典型错误"
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">核心准则要求</label>
            <Textarea
              rows={2}
              required
              value={editRule.rule}
              onChange={(e) => setEditRule({ ...editRule, rule: e.target.value })}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium">具体落地配方（可选）</label>
            <Textarea
              rows={2}
              value={editRule.recipe}
              onChange={(e) => setEditRule({ ...editRule, recipe: e.target.value })}
            />
          </div>
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="outline" size="sm" onClick={() => setRuleModalOpen(false)}>
              取消
            </Button>
            <Button type="submit" size="sm">
              保存并同步至 Skill
            </Button>
          </div>
        </form>
      </DialogModal>
    </div>
  );
}
