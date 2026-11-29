import type { HarnessAgentResumeSessionState, HarnessAgentSession } from "@ai-sdk/harness/agent";
import { APIError, type Command, type Sandbox } from "@vercel/sandbox";
import { forgetProjectBridge, projectBridge } from "./store";

const idleTimeout = 5 * 60_000;

export type ProjectSession = {
  taskId: string;
  sandbox: Sandbox;
  session: HarnessAgentSession;
  access: ProjectSessionAccess;
  sandboxExpiresAt: number;
};

export type ProjectSessionAccess = {
  ownsExecution: () => boolean;
  commandId?: string;
};

type IdleSession = {
  runtime: ProjectSession;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
};

const idleSessions = new Map<string, IdleSession>();
const closingSessions = new Map<string, Promise<void>>();

export function canCloseBridge(access: ProjectSessionAccess, url: URL) {
  const { commandId } = access;
  if (!commandId) return false;
  const commandPath = `/cmd/${encodeURIComponent(commandId)}`;
  return url.pathname.endsWith(commandPath) || url.pathname.endsWith(`${commandPath}/kill`);
}

export async function stopProjectSession(projectId: string, runtime: ProjectSession) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const resume = await Promise.race([
      runtime.session.stop(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Session shutdown timed out")), 15_000);
      }),
    ]);
    if (!resume.continueFrom && runtime.access.commandId) forgetProjectBridge(projectId, runtime.access.commandId);
    return resume;
  } finally {
    clearTimeout(timer);
  }
}

export function closeProjectSession(projectId: string, runtime: ProjectSession) {
  const closing = (async () => {
    try {
      await stopProjectSession(projectId, runtime);
    } catch (cause) {
      // The next opener can still reclaim the exact recorded command.
      console.warn("Idle Agent session could not close", cause instanceof Error ? cause.name : "Unknown");
    }
  })().finally(() => {
    if (closingSessions.get(projectId) === closing) closingSessions.delete(projectId);
  });
  closingSessions.set(projectId, closing);
  return closing;
}

export async function takeProjectSession(projectId: string, taskId: string, minimumRemaining: number) {
  await closingSessions.get(projectId);
  const idle = idleSessions.get(projectId);
  if (!idle) return;
  idleSessions.delete(projectId);
  clearTimeout(idle.timer);

  const { runtime } = idle;
  const now = Date.now();
  if (runtime.taskId === taskId && idle.expiresAt > now &&
    runtime.sandboxExpiresAt - now >= minimumRemaining &&
    projectBridge(projectId)?.commandId === runtime.access.commandId) {
    return runtime;
  }
  await closeProjectSession(projectId, runtime);
}

export function parkProjectSession(projectId: string, runtime: ProjectSession) {
  // Release the prior request's lease closure while the bridge is idle.
  runtime.access.ownsExecution = () => false;
  const expiresAt = Date.now() + idleTimeout;
  const timer = setTimeout(() => {
    idleSessions.delete(projectId);
    void closeProjectSession(projectId, runtime);
  }, idleTimeout);
  timer.unref();
  idleSessions.set(projectId, { runtime, expiresAt, timer });
}

export async function reclaimProjectBridge(projectId: string, sandbox: Sandbox, signal: AbortSignal) {
  const bridge = projectBridge(projectId);
  if (!bridge) return;
  const session = sandbox.currentSession();
  if (session.sessionId === bridge.sandboxSessionId) {
    try {
      const command = await session.getCommand(bridge.commandId, { signal });
      await command.kill("SIGKILL", { abortSignal: signal });
      await command.wait({ signal });
    } catch (cause) {
      if (!(cause instanceof APIError && cause.response.status === 404)) throw cause;
    }
  }
  forgetProjectBridge(projectId, bridge.commandId);
}

export async function trackBridgeCommand<T>(
  sandbox: Sandbox,
  onBridge: (commandId: string) => void,
  start: () => Promise<T>,
) {
  const runCommand = sandbox.runCommand;
  // The adapter exposes a process handle without a command ID. Record the native
  // command here so a replacement server can free the port after a restart.
  sandbox.runCommand = (async (...args: unknown[]) => {
    const command: Command = await Reflect.apply(runCommand, sandbox, args);
    const params = args[0];
    if (typeof params === "object" && params !== null && "detached" in params && params.detached === true &&
      "env" in params && typeof params.env === "object" && params.env !== null && "BRIDGE_WS_PORT" in params.env) {
      try {
        onBridge(command.cmdId);
      } catch (cause) {
        await command.kill("SIGKILL", { abortSignal: AbortSignal.timeout(5_000) }).catch(() => {});
        throw cause;
      }
    }
    return command;
  }) as typeof sandbox.runCommand;
  try {
    return await start();
  } finally {
    sandbox.runCommand = runCommand;
  }
}

export function claudeResume(sessionId: string): HarnessAgentResumeSessionState {
  // The Claude adapter accepts the exact conversation ID from finish metadata.
  return {
    type: "resume-session", harnessId: "claude-code", specificationVersion: "harness-v1",
    data: { claudeSessionId: sessionId },
  };
}
