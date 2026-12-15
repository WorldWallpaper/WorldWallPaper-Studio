import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, ExternalLink, Image, Loader2, MessagesSquare, PlugZap } from "lucide-react";
import { DialogModal } from "@/components/ui/overlays";
import { Button, Input, NativeSelect, Tabs, TabsList, TabsTrigger } from "@/components/ui/primitives";
import { studioGet, studioPost } from "@/lib/client";

type Slot = "chat" | "image";
type Profile = {
  provider: "auto" | "chatgpt" | "custom" | "openai";
  model: string;
  base: string;
  has_key: boolean;
};
type Account = { pending: boolean; url: string; signed_in: boolean };
type Settings = Record<Slot, Profile> & {
  demo: boolean;
  account: Account;
  revision: string;
  models: string[];
  image_status: { enabled: boolean; model: string; host: string; reason: string };
};
type Draft = Profile & { key: string };
const official = "https://api.openai.com/v1";
const blank: Draft = { provider: "auto", model: "", base: "", key: "", has_key: false };
const failure = (e: unknown) => ({ error: true, text: e instanceof Error ? e.message : "请求失败，请重试。" });

export function AISettings({ close }: { close: () => void }) {
  const client = useQueryClient();
  const [settings, setSettings] = useState<Settings>();
  const [slot, setSlot] = useState<Slot>("chat");
  const [drafts, setDrafts] = useState({ chat: blank, image: blank });
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>();
  const [retry, setRetry] = useState(0);
  const [confirmLogout, setConfirmLogout] = useState(false);

  useEffect(() => {
    const abort = new AbortController();
    setNotice(undefined);
    studioGet<Settings>("ai_settings/view", { trusted: true, signal: abort.signal })
      .then((s) => {
        setSettings(s);
        setDrafts({ chat: { ...s.chat, key: "" }, image: { ...s.image, key: "" } });
      })
      .catch((err) => { if (!abort.signal.aborted) setNotice(failure(err)); });
    return () => abort.abort();
  }, [retry]);

  const account = settings?.account;
  useEffect(() => {
    if (!account?.pending) return;
    const abort = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        const next = await studioGet<Account>("ai_settings/account", { trusted: true, signal: abort.signal });
        if (abort.signal.aborted) return;
        setSettings((s) => s && { ...s, account: next });
        if (!next.pending) {
          setNotice(next.signed_in ? { text: "已登录，选择模型后保存即可使用。" } :
            { error: true, text: "登录未完成。请检查网络及本机 1455 端口，再重试。" });
          return;
        }
      } catch {
        if (abort.signal.aborted) return;
        setNotice({ error: true, text: "暂时无法获取登录状态，正在重试。" });
      }
      timer = window.setTimeout(poll, 1500);
    };
    timer = window.setTimeout(poll, 800);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [account?.pending]);

  const draft = drafts[slot];
  const saved = settings?.[slot];
  const chat = slot === "chat";
  const api = draft.provider === "custom" || draft.provider === "openai";
  const keepKey = !!saved?.has_key && saved.provider === draft.provider && saved.base === draft.base;
  const update = (changes: Partial<Draft>) => {
    setDrafts((d) => ({ ...d, [slot]: { ...d[slot], ...changes } }));
    setNotice(undefined);
    setConfirmLogout(false);
  };
  const select = (provider: Profile["provider"]) => {
    if (provider === saved?.provider) return update({ ...saved, key: "" });
    update({ ...blank, provider, base: provider === "openai" ? official : "",
      model: provider === "chatgpt" ? settings?.models[0] || "" : provider === "openai" && !chat ? "gpt-image-2" : "" });
  };
  async function run(action: "login" | "cancel" | "logout" | "save" | "test") {
    if (!settings || busy) return;
    setBusy(action);
    setNotice(undefined);
    try {
      const payload = { slot, revision: settings.revision };
      if (action === "login" || action === "cancel") {
        const next = await studioPost<Account>("ai_settings/" + action, payload);
        setSettings((s) => s && { ...s, account: next });
      } else if (action === "test") {
        const result = await studioPost<{message: string}>("ai_settings/test", { ...payload, ...draft, keep_key: keepKey });
        setNotice({ text: result.message });
      } else {
        const next = await studioPost<Settings>("ai_settings/" + action,
          action === "logout" ? payload : { ...payload, ...draft, keep_key: keepKey });
        setSettings(next);
        setDrafts((d) => ({ ...d, [slot]: { ...next[slot], key: "" } }));
        setConfirmLogout(false);
        setNotice({ text: action === "logout" ? "已退出此工作台的 ChatGPT 账号。" :
          chat ? "对话设置已保存，下次发送时生效。" : "生图设置已保存，下次生图时生效。" });
        void client.invalidateQueries();
      }
    } catch (err) {
      setNotice(failure(err));
    } finally {
      setBusy("");
    }
  }

  const waiting = draft.provider === "chatgpt" && !account?.signed_in;
  return (
    <DialogModal open onOpenChange={(open) => { if (!open && !busy) close(); }} title="AI 设置"
      description={settings?.demo ? "仅此演示项目生效。演示模式下不会生成图片。" : "仅保存到本机的当前工作台。"}>
      {settings ? <>
        <Tabs value={slot} onValueChange={(s) => { setSlot(s as Slot); setNotice(undefined); setConfirmLogout(false); }}>
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="chat" disabled={!!busy}><MessagesSquare className="mr-2 size-4" />对话</TabsTrigger>
            <TabsTrigger value="image" disabled={!!busy}><Image className="mr-2 size-4" />生图</TabsTrigger>
          </TabsList>
        </Tabs>
        <fieldset disabled={!!busy} className="grid min-w-0 gap-3 text-sm">
          <label className="grid gap-1.5">服务商
            <NativeSelect value={draft.provider} onChange={(e) => select(e.target.value as Profile["provider"])}>
              <option value="auto">自动 · 沿用本机配置</option>
              {chat && <option value="chatgpt">ChatGPT 账号</option>}
              <option value="openai">OpenAI API</option>
              <option value="custom">自定义兼容服务</option>
            </NativeSelect>
          </label>
          {draft.provider === "auto" && (
            <div className="rounded-lg bg-muted/60 p-3 text-sm leading-relaxed">
              {chat ? "优先使用本机 Codex API 或 Pi 的配置。尚未配置时，请在上方选择 ChatGPT 账号或 API 服务。" :
                saved?.provider !== "auto" ? "保存后恢复本机 Codex 或环境变量指定的生图服务。" :
                settings.image_status.enabled ? settings.image_status.host + " · " + settings.image_status.model : settings.image_status.reason}
            </div>
          )}
          {draft.provider === "chatgpt" && <div className="grid gap-2">
            {account?.signed_in ?
              <div className="flex items-center justify-between gap-2 rounded-lg bg-muted/60 p-3">
                {confirmLogout ? "退出此工作台的账号？" : "ChatGPT 已登录"}
                <div className="flex gap-1">
                  {confirmLogout && <Button size="sm" variant="ghost" onClick={() => setConfirmLogout(false)}>取消</Button>}
                  <Button size="sm" variant={confirmLogout ? "destructive" : "outline"}
                    onClick={() => confirmLogout ? void run("logout") : setConfirmLogout(true)}>
                    {confirmLogout ? "确认退出" : "退出登录"}
                  </Button>
                </div>
              </div> : account?.pending ?
              <div className="flex items-center justify-between gap-2">
                {account.url ? <Button asChild><a href={account.url} rel="noopener noreferrer" target="_blank">
                  前往 OpenAI 授权 <ExternalLink className="size-4" />
                </a></Button> : <span>正在准备登录…</span>}
                <Button variant="ghost" onClick={() => void run("cancel")}>取消登录</Button>
              </div> : <Button variant="outline" onClick={() => void run("login")}>登录 ChatGPT</Button>}
            {account?.pending && account.url && <p className="text-xs text-muted-foreground">请在 3 分钟内完成授权，然后回到此处。</p>}
            <label className="grid gap-1.5">对话模型
              <NativeSelect value={draft.model} onChange={(e) => update({ model: e.target.value })}>
                {settings.models.map((m) => <option key={m}>{m}</option>)}
              </NativeSelect>
            </label>
          </div>}
          {api && <>
            <label className="grid gap-1.5">API 地址
              <Input type="url" spellCheck={false} readOnly={draft.provider === "openai"} value={draft.base}
                placeholder="https://example.com/v1" onChange={(e) => update({ base: e.target.value.trim(), key: "" })} />
              <span className="text-xs text-muted-foreground">{chat ? "需支持 Responses API。" : "需支持图片生成和编辑接口。"}请填根地址。</span>
            </label>
            <label className="grid gap-1.5">{chat ? "对话模型" : "生图模型"}
              <Input spellCheck={false} value={draft.model} placeholder="填写服务商提供的模型 ID" onChange={(e) => update({ model: e.target.value })} />
            </label>
            <label className="grid gap-1.5">API 密钥
              <Input autoComplete="new-password" type="password" value={draft.key} spellCheck={false}
                placeholder={keepKey ? "已保存，留空沿用原密钥" : "输入密钥，本机服务可留空"} onChange={(e) => update({ key: e.target.value.trim() })} />
            </label>
          </>}
          {saved?.has_key && !keepKey && <p className="text-xs text-amber-700 dark:text-amber-400">保存后将移除原服务的密钥。</p>}
        </fieldset>
      </> : !notice ? <p role="status">正在读取本机设置…</p> : null}
      {notice && <p role={notice.error ? "alert" : "status"} className={"flex items-center gap-2 text-sm " +
        (notice.error ? "text-destructive" : "text-emerald-700 dark:text-emerald-400")}>
        {!notice.error && <CheckCircle2 className="size-4 shrink-0" />}{notice.text}
      </p>}
      {settings ? <div className="flex justify-between gap-2 border-t pt-4">
        <Button variant="outline" disabled={!!busy || waiting} onClick={() => void run("test")}>
          {busy === "test" ? <Loader2 className="size-4 animate-spin" /> : <PlugZap className="size-4" />}
          {api ? "测试连接" : "检查配置"}
        </Button>
        <Button disabled={!!busy || waiting} onClick={() => void run("save")}>
          {busy === "save" ? "保存中…" : chat ? "保存对话设置" : "保存生图设置"}
        </Button>
      </div> : notice ? <Button onClick={() => setRetry((i) => i + 1)}>重试</Button> : null}
    </DialogModal>
  );
}
