import { z } from "zod";
import { parseSkillUpload, skillName, SkillUploadError } from "@/lib/server/skill-package";
import { deleteProjectSkill, getInstalledSkillBundle, getProjectSkill, getProjectSkills, installProjectSkill, projectExists, setProjectSkillEnabled } from "@/lib/server/store";
import type { SkillDetail, SkillFilePreview, SkillPreview } from "@/lib/workbench";

type Context = { params: Promise<{ projectId: string }> };
const projectIdSchema = z.uuid();
const version = z.uuid();
const remove = z.object({ name: skillName, versionId: version });
const toggle = remove.extend({ enabled: z.boolean() });
const detailQuery = remove.extend({ path: z.string().min(1).max(240).nullable() });
const versionConflict = "这个 Skill 已更改，请刷新后再试。";
const noStore = { headers: { "Cache-Control": "no-store" } };
const previewLimit = 256 * 1024;

async function selectedProject(context: Context) {
  const { projectId } = await context.params;
  if (projectIdSchema.safeParse(projectId).success && projectExists(projectId)) return projectId;
}

function projectNotFound() {
  return new Response("项目不存在。", { status: 404 });
}

function uploadFailure(error: unknown) {
  if (error instanceof SkillUploadError) return new Response(error.message, { status: error.status });
  throw error;
}

function filePreview(content: string): SkillFilePreview {
  return { content: content.slice(0, previewLimit), truncated: content.length > previewLimit };
}

export async function GET(request: Request, context: Context) {
  const projectId = await selectedProject(context);
  if (!projectId) return projectNotFound();
  const query = new URL(request.url).searchParams;
  if (!query.has("name") && !query.has("versionId") && !query.has("path")) {
    return Response.json(getProjectSkills(projectId), noStore);
  }
  const input = detailQuery.safeParse({ name: query.get("name"), versionId: query.get("versionId"), path: query.get("path") });
  if (!input.success) return new Response("Skill 信息无效。", { ...noStore, status: 400 });
  const { name, versionId, path } = input.data;
  const bundle = getInstalledSkillBundle(projectId, name, versionId);
  if (!bundle) return new Response("当前项目中找不到这个版本的 Skill。", { ...noStore, status: 404 });
  if (path !== null) {
    const content = path === "SKILL.md" ? bundle.content : bundle.files.find(file => file.path === path)?.content;
    if (content === undefined) return new Response("找不到这个 Skill 文件。", { ...noStore, status: 404 });
    return Response.json(filePreview(content), noStore);
  }
  return Response.json({
    files: ["SKILL.md", ...bundle.files.map(file => file.path)],
    metadata: bundle.metadata ?? [{ key: "name", value: bundle.name }, { key: "description", value: bundle.description }],
    manifest: filePreview(bundle.content),
  } satisfies SkillDetail, noStore);
}

export async function POST(request: Request, context: Context) {
  const projectId = await selectedProject(context);
  if (!projectId) return projectNotFound();
  try {
    const { name, description, files } = await parseSkillUpload(request);
    return Response.json({
      name, description, files: ["SKILL.md", ...files.map(file => file.path)],
      currentVersionId: getProjectSkill(projectId, name)?.versionId ?? null,
    } satisfies SkillPreview);
  } catch (error) {
    return uploadFailure(error);
  }
}

export async function PUT(request: Request, context: Context) {
  const projectId = await selectedProject(context);
  if (!projectId) return projectNotFound();
  const expected = z.union([version, z.literal("new")]).safeParse(request.headers.get("x-skill-version"));
  if (!expected.success) return new Response("请先预览上传的 Skill。", { status: 400 });
  try {
    const bundle = await parseSkillUpload(request);
    const skill = installProjectSkill(projectId, bundle, expected.data === "new" ? null : expected.data);
    return skill ? Response.json(skill) : new Response(versionConflict, { status: 409 });
  } catch (error) {
    return uploadFailure(error);
  }
}

export async function PATCH(request: Request, context: Context) {
  const projectId = await selectedProject(context);
  if (!projectId) return projectNotFound();
  const input = toggle.safeParse(await request.json().catch(() => null));
  if (!input.success) return new Response("Skill 信息无效。", { status: 400 });
  const { name, versionId, enabled } = input.data;
  const skill = setProjectSkillEnabled(projectId, name, versionId, enabled);
  return skill ? Response.json(skill) : new Response(versionConflict, { status: 409 });
}

export async function DELETE(request: Request, context: Context) {
  const projectId = await selectedProject(context);
  if (!projectId) return projectNotFound();
  const input = remove.safeParse(await request.json().catch(() => null));
  if (!input.success) return new Response("Skill 信息无效。", { status: 400 });
  const { name, versionId } = input.data;
  return deleteProjectSkill(projectId, name, versionId)
    ? new Response(null, { status: 204 })
    : new Response(versionConflict, { status: 409 });
}
