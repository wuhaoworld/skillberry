import { after } from "next/server";
import { z } from "zod";
import { recoverRuns } from "@/lib/server/run-recovery";
import { getTaskHistory } from "@/lib/server/store";

const taskIdSchema = z.uuid();
const cursor = z.coerce.number().int().positive();
const historyQuery = z.union([
  z.object({ before: cursor, since: z.undefined(), revision: z.undefined() }),
  z.object({ since: cursor, revision: z.coerce.number().int().nonnegative(), before: z.undefined() }),
  z.object({ before: z.undefined(), since: z.undefined(), revision: z.undefined() }),
]);
const noStore = { headers: { "Cache-Control": "no-store" } };

export async function GET(request: Request, context: RouteContext<"/api/tasks/[taskId]">) {
  const { taskId } = await context.params;
  if (!taskIdSchema.safeParse(taskId).success) return new Response("任务不存在。", { ...noStore, status: 404 });
  const params = new URL(request.url).searchParams;
  const input = historyQuery.safeParse({
    before: params.get("before") ?? undefined,
    since: params.get("since") ?? undefined,
    revision: params.get("revision") ?? undefined,
  });
  if (!input.success) return new Response("任务历史分页参数无效。", { ...noStore, status: 400 });
  const history = getTaskHistory(taskId, input.data);
  if (!history) return new Response("任务不存在。", { ...noStore, status: 404 });
  if (history.task.recovering) after(() => recoverRuns(history.task.projectId));
  return Response.json(history, noStore);
}
