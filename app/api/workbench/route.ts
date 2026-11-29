import { after } from "next/server";
import { availableModels } from "@/lib/server/environment";
import { recoverRuns } from "@/lib/server/run-recovery";
import { getProjects, getTasks } from "@/lib/server/store";
import type { Workbench } from "@/lib/workbench";

export function GET() {
  const tasks = getTasks();
  if (tasks.some(task => task.recovering)) after(() => recoverRuns());
  return Response.json({
    projects: getProjects(), tasks, models: availableModels(),
  } satisfies Workbench, { headers: { "Cache-Control": "no-store" } });
}
