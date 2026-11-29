"use client";

import { useEffect, useState } from "react";
import { ChevronRight, FileCode2, FileText, Folder, Layers, X } from "lucide-react";
import { Streamdown } from "streamdown";
import { Button } from "@/components/ui/button";
import { DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { InstalledSkill, SkillDetail, SkillFilePreview, SkillMetadataField } from "@/lib/workbench";

const manifestPath = "SKILL.md";
const fileTreeRowClassName = "flex w-full cursor-pointer items-center gap-2 rounded-lg py-2 ps-7 pe-3 text-left hover:bg-muted";
const labels = new Map([
  ["name", "名称"],
  ["description", "描述"],
  ["license", "许可证"],
  ["compatibility", "兼容性"],
  ["allowed-tools", "可用工具"],
  ["metadata", "元数据"],
  ["author", "作者"],
  ["date", "日期"],
]);

type FileTree = { folders: Map<string, FileTree>; files: string[] };

function toFileTree(paths: string[]): FileTree {
  const root: FileTree = { folders: new Map(), files: [] };
  for (const path of paths) {
    let branch = root;
    for (const name of path.split("/").slice(0, -1)) {
      let folder = branch.folders.get(name);
      if (!folder) {
        folder = { folders: new Map(), files: [] };
        branch.folders.set(name, folder);
      }
      branch = folder;
    }
    branch.files.push(path);
  }
  return root;
}

function Files({ tree, selected, onSelect }: {
  tree: FileTree;
  selected: string;
  onSelect: (path: string) => void;
}) {
  const entries = [...tree.folders].map(([name, folder]) => (
    <li key={name}>
      <details open className="[&[open]>summary>svg:first-child]:rotate-90">
        <summary className={`${fileTreeRowClassName} relative list-none [&::-webkit-details-marker]:hidden`}>
          <ChevronRight className="absolute inset-s-2 size-3.5 transition-transform motion-reduce:transition-none" aria-hidden="true" />
          <Folder className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate" title={name}>{name}</span>
        </summary>
        <div className="ps-4">
          <Files tree={folder} selected={selected} onSelect={onSelect} />
        </div>
      </details>
    </li>
  ));

  function renderFile(path: string) {
    const name = path.split("/").at(-1);
    const Icon = /\.(md|txt)$/i.test(path) ? FileText : FileCode2;
    return (
      <li key={path}>
        <button type="button" aria-current={selected === path ? "true" : undefined}
          className={`${fileTreeRowClassName} aria-current:bg-muted aria-current:font-medium`}
          onClick={() => onSelect(path)} title={path}>
          <Icon className="size-4 shrink-0" aria-hidden="true" />
          <span className="truncate">{name}</span>
        </button>
      </li>
    );
  }

  return (
    <ul className="space-y-0.5">
      {tree.files.includes(manifestPath) && renderFile(manifestPath)}
      {entries}
      {tree.files.filter(path => path !== manifestPath).map(renderFile)}
    </ul>
  );
}

function usePreview<T>(url: string) {
  const [result, setResult] = useState<T>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
        if (!response.ok) throw new Error(response.status < 500 ? await response.text() : "");
        const data: T = await response.json();
        if (!controller.signal.aborted) setResult(data);
      } catch (cause) {
        if (!controller.signal.aborted) setError(
          (cause instanceof Error && cause.message) || "暂时无法加载预览。",
        );
      }
    }
    void load();
    return () => controller.abort();
  }, [url, attempt]);

  return { result, error, retry: () => { setError(""); setAttempt(previous => previous + 1); } };
}

function PreviewStatus({ error, retry }: { error: string; retry: () => void }) {
  return error ? (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
      <span>{error}</span>
      <Button variant="outline" size="sm" onClick={retry}>重试</Button>
    </div>
  ) : (
    <p role="status" className="text-sm text-muted-foreground">正在加载预览…</p>
  );
}

function FilePreview({ path, file }: { path: string; file: SkillFilePreview }) {
  return (
    <>
      {file.truncated && <p className="mb-3 text-xs text-muted-foreground">文件较大，仅预览前 262,144 个字符。</p>}
      {!file.content ? (
        <p className="text-sm text-muted-foreground">这个文件为空。</p>
      ) : /\.md$/i.test(path) ? (
        <Streamdown mode="static" skipHtml controls={false} className="min-w-0 space-y-4 text-sm/7 wrap-anywhere sm:text-base/7">
          {file.content}
        </Streamdown>
      ) : (
        <pre className="overflow-x-auto rounded-xl border bg-muted/40 p-4 font-mono text-xs/6 sm:text-sm/6">{file.content}</pre>
      )}
    </>
  );
}

function AttachmentPreview({ url, path }: { url: string; path: string }) {
  const { result, error, retry } = usePreview<SkillFilePreview>(`${url}&${new URLSearchParams({ path })}`);
  return result ? <FilePreview path={path} file={result} /> : <PreviewStatus error={error} retry={retry} />;
}

function Metadata({ fields }: { fields: SkillMetadataField[] }) {
  return (
    <dl className="mb-5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-3 rounded-2xl border p-4 text-sm/6 sm:mb-6 sm:grid-cols-[minmax(6rem,1fr)_4fr] sm:gap-x-6 sm:p-5 sm:text-base/6">
      {fields.map(({ key, value }) => (
        <div key={key} className="contents">
          <dt className="max-w-24 text-muted-foreground wrap-anywhere sm:max-w-none">{labels.get(key) ?? key}</dt>
          <dd className="wrap-anywhere whitespace-pre-wrap">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SkillDetailBody({ url }: { url: string }) {
  const { result, error, retry } = usePreview<SkillDetail>(url);
  const [selected, setSelected] = useState(manifestPath);
  if (!result) return <PreviewStatus error={error} retry={retry} />;

  return (
    <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] gap-4 sm:grid-cols-[minmax(10rem,1fr)_minmax(0,2.8fr)] sm:grid-rows-[minmax(0,1fr)] sm:gap-6">
      <nav aria-label="Skill 文件" className="max-h-[28dvh] min-w-0 overflow-auto overscroll-contain sm:max-h-none">
        <Files tree={toFileTree(result.files)} selected={selected} onSelect={setSelected} />
      </nav>
      <section key={selected} aria-label={`${selected} 预览`} tabIndex={0}
        className="min-w-0 overflow-auto overscroll-contain rounded-lg focus-visible:outline-ring sm:pr-1">
        {selected === manifestPath ? (
          <>
            <Metadata fields={result.metadata} />
            <FilePreview path={manifestPath} file={result.manifest} />
          </>
        ) : (
          <AttachmentPreview url={url} path={selected} />
        )}
      </section>
    </div>
  );
}

export function SkillDetailDialog({ url, skill }: { url: string; skill: InstalledSkill }) {
  const { name, versionId } = skill;
  const query = new URLSearchParams({ name, versionId });

  return (
    <DialogContent showCloseButton={false}
      className="flex h-[calc(100dvh-1rem)] max-w-[calc(100%-1rem)] flex-col gap-5 overflow-hidden rounded-2xl p-4 shadow-xl sm:h-[min(52rem,calc(100dvh-3rem))] sm:max-w-[min(72rem,calc(100%-3rem))] sm:gap-7 sm:rounded-3xl sm:p-7">
      <header className="flex shrink-0 items-center gap-2.5 sm:gap-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border bg-muted/30 sm:size-9">
          <Layers className="size-4 text-muted-foreground" aria-hidden="true" />
        </span>
        <DialogTitle className="min-w-0 truncate text-base/6 font-semibold sm:text-lg/7" title={name}>{name}</DialogTitle>
        <DialogClose render={<Button className="ml-auto shrink-0" variant="ghost" size="icon-sm" aria-label="关闭 Skill 详情" />}>
          <X className="size-4" />
        </DialogClose>
      </header>
      <SkillDetailBody url={`${url}?${query}`} />
    </DialogContent>
  );
}
