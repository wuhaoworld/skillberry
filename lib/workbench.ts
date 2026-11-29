import type { UIMessage } from "ai";

export type Project = {
  id: string;
  name: string;
  status: "preparing" | "ready" | "failed" | "unavailable";
  updatedAt: number;
  enabledSkills: string[];
};

export const skillZipLimitMb = 20;
export const skillZipLimit = skillZipLimitMb * 1024 * 1024;

export type InstalledSkill = {
  name: string;
  description: string;
  versionId: string;
  enabled: boolean;
  fileCount: number;
};

export type SkillPreview = Pick<InstalledSkill, "name" | "description"> & {
  files: string[];
  currentVersionId: string | null;
};

export type SkillMetadataField = { key: string; value: string };
export type SkillFilePreview = { content: string; truncated: boolean };
export type SkillDetail = {
  files: string[];
  metadata: SkillMetadataField[];
  manifest: SkillFilePreview;
};

export type RunStatus = "running" | "completed" | "failed" | "stopped";

export type Task = {
  id: string;
  projectId: string;
  title: string;
  updatedAt: number;
  runId: string;
  model: string;
  status: RunStatus;
  error: string | null;
  stopping: boolean;
  recovering: boolean;
  retryable: boolean;
  contextLost: boolean;
};

export type TaskHistoryRun = { cursor: number; revision: number; messages: UIMessage[] };
export type TaskHistory = { task: Task; runs: TaskHistoryRun[]; hasMore: boolean };
export type Model = { id: string; name: string };
export type Workbench = { projects: Project[]; tasks: Task[]; models: Model[] };
