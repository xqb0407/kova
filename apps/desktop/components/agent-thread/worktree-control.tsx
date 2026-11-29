"use client";

import { useEffect, useState } from "react";
import { useAuiState } from "@assistant-ui/react";
import { ChevronDownIcon, GitBranchIcon, Loader2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Segmented } from "@/components/custom-ui/segmented";
import { isDesktop } from "@/lib/desktop-env";
import { useT } from "@/lib/i18n";
import { gitBranches, type GitBranches } from "@/lib/git/git";
import { useGitStatus } from "@/lib/git/git-status";
import { useWorkspace, useWorkspaceProjectId } from "@/lib/workspace/workspace-store";
import { isRemoteWorkspace } from "@/lib/workspace/remote-projects";
import { setWorktreeDraft, useWorktreeDraft } from "@/lib/workspace/worktree-draft";
import { piSessionIdForThread, useSessionPrefsVersion } from "@/lib/pi/pi-thread-adapter";

export function WorktreeControl() {
  const t = useT();
  const threadId = useAuiState((s) => s.threads.mainThreadId);
  const hasMessages = useAuiState((s) => s.thread.messages.length > 0);
  const workspace = useWorkspace();
  const projectId = useWorkspaceProjectId();
  const draft = useWorktreeDraft(threadId);
  const { status } = useGitStatus(workspace);
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranches | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  // 弹层开合动画结束后触发滑块重测：动画期间 getBoundingClientRect 带缩放，
  // 记下来会让蓝胶囊停偏（transform 不触发 ResizeObserver）。
  const [popoverSettled, setPopoverSettled] = useState(0);
  const busy = draft?.status === "creating";
  const selected = Boolean(draft && draft.request.repoRoot === workspace);

  useEffect(() => {
    if (draft && (draft.request.repoRoot !== workspace || draft.request.projectId !== projectId) && !busy) setWorktreeDraft(threadId, null);
  }, [threadId, workspace, projectId, draft, busy]);

  useEffect(() => {
    if (!open || !workspace) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void gitBranches(workspace).then((value) => {
      if (!cancelled) {
        setBranches(value);
        if (!value) setError(t("chat.worktree.branchFailed"));
      }
    }).catch((err) => {
      if (!cancelled) setError(String(err));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [workspace, open, retry, t]);

  useSessionPrefsVersion();
  const sessionId = piSessionIdForThread(threadId);
  if (!isDesktop() || (hasMessages && !busy && draft?.status !== "failed") || (sessionId && !busy) || !workspace || !projectId || isRemoteWorkspace(workspace) || !status || status.unborn) return null;
  const choose = (base: string, include = draft?.request.includeUncommitted ?? false) =>
    setWorktreeDraft(threadId, { projectId, repoRoot: workspace, base, includeUncommitted: include });
  const base = draft?.request.base ?? branches?.current ?? status.branch ?? "HEAD";
  const branchNames = [...new Set([base, ...(branches?.branches.map((b) => b.name) ?? [])])];

  return <div className="flex min-w-0 flex-wrap items-center gap-2">
    <Popover
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(next) => {
        if (next) setPopoverSettled((value) => value + 1);
      }}
    >
      <PopoverTrigger render={<Button type="button" variant="ghost" size="sm" className="h-7 gap-1.5 px-2" disabled={busy} aria-label={t("chat.worktree.location")}>
        {busy ? <Loader2Icon className="size-3.5 animate-spin" /> : <GitBranchIcon className="size-3.5" />}
        {selected ? t("chat.worktree.isolated") : t("chat.worktree.local")}
        <ChevronDownIcon className="size-3" />
      </Button>} />
      <PopoverContent align="start" className="w-80 max-w-[calc(100vw-2rem)] gap-4">
        <PopoverTitle>{t("chat.worktree.location")}</PopoverTitle>
        <Segmented
          value={selected ? "worktree" : "local"}
          disabled={busy}
          stretch
          size="md"
          ariaLabel={t("chat.worktree.location")}
          remeasureKey={popoverSettled}
          options={[
            { value: "local", label: t("chat.worktree.local") },
            { value: "worktree", label: t("chat.worktree.isolated") },
          ]}
          onChange={(value) => value === "local" ? setWorktreeDraft(threadId, null) : choose(base)}
        />
        {selected && <>
          <p className="text-muted-foreground text-ui leading-5">{t("chat.worktree.description")}</p>
          <div className="flex flex-col gap-2">
            <label htmlFor={`worktree-base-${threadId}`} className="text-ui font-medium">{t("chat.worktree.base")}</label>
            <Select value={base} onValueChange={(value) => { if (value) choose(value); }} items={branchNames.map((name) => ({ value: name, label: name }))} disabled={loading || busy}>
              <SelectTrigger id={`worktree-base-${threadId}`} className="w-full"><SelectValue /></SelectTrigger>
              <SelectContent>{branchNames.map((name) => <SelectItem key={name} value={name}>{name}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <label className="flex items-center justify-between gap-3 text-ui">
            {t("chat.worktree.include")}
            <Switch disabled={busy} aria-label={t("chat.worktree.include")} checked={draft?.request.includeUncommitted ?? false} onCheckedChange={(value) => choose(base, value)} />
          </label>
          {error && <div role="alert" className="text-destructive text-ui"><p>{error}</p><Button variant="ghost" size="sm" onClick={() => setRetry((value) => value + 1)}>{t("chat.worktree.retry")}</Button></div>}
        </>}
      </PopoverContent>
    </Popover>
    {busy && <span role="status" className="text-muted-foreground text-ui">{t("chat.worktree.creating")}</span>}
    {draft?.status === "failed" && <span role="alert" title={draft.error} className="text-destructive text-ui">{t("chat.worktree.failed")}</span>}
  </div>;
}
