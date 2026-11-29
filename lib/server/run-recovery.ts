import { isolateProjectRun } from "@/lib/server/environment";
import { claimRunRecoveries, finishRunRecovery, ownsRunRecovery } from "@/lib/server/store";

export async function recoverRuns(projectId?: string) {
  await Promise.all(claimRunRecoveries(projectId).map(async recovery => {
    try {
      // A new attempt cannot start a Harness before recording its sandbox session.
      const result = recovery.attemptId && !recovery.sandboxSessionId
        ? "isolated"
        : await isolateProjectRun(recovery.projectId, recovery.sandboxSessionId, () => ownsRunRecovery(recovery));
      if (result !== "pending") finishRunRecovery(recovery, result === "missing");
    } catch (error) {
      // Leave the project locked. A later request can retry after this recovery lease expires.
      console.warn("Run recovery could not confirm sandbox shutdown", recovery.id, error instanceof Error ? error.name : "Unknown");
    }
  }));
}
