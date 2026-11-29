import { consumeStream, createUIMessageStream, createUIMessageStreamResponse, readUIMessageStream, toUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import type { HarnessAgentResumeSessionState } from "@ai-sdk/harness/agent";
import { after } from "next/server";
import { z } from "zod";
import { attachmentLimitMessage, attachmentTypeMessage } from "@/lib/chat-attachments";
import { attachmentPrompt, chatAttachmentsSchema } from "@/lib/server/chat-attachments";
import { availableModels, keepProjectAwake, networkSession, openProject, projectAgent, WorkspaceUnavailable } from "@/lib/server/environment";
import { canCloseBridge, claudeResume, closeProjectSession, parkProjectSession, reclaimProjectBridge, stopProjectSession, takeProjectSession, trackBridgeCommand, type ProjectSession, type ProjectSessionAccess } from "@/lib/server/project-session";
import type { SkillBundle } from "@/lib/server/skill-package";
import { recoverRuns } from "@/lib/server/run-recovery";
import { attachRunSandbox, beginRun, deferRunRecovery, endRun, heartbeat, ownsRun, recordProjectBridge, requestStop, retryableStartupError, saveResponse } from "@/lib/server/store";
import type { RunStatus } from "@/lib/workbench";

const runKey = z.object({ taskId: z.uuid(), id: z.uuid() });
const send = runKey.extend({
  projectId: z.uuid(), model: z.string(), text: z.string().trim().max(20_000),
  retry: z.boolean().optional(), attachments: z.unknown().optional(),
});
const skillCall = z.object({ skill: z.string() });
const skillFileCall = z.object({ name: z.string(), path: z.string() });
const contextError = "原对话上下文已无法恢复。请在此项目中新建对话。";
const runTimeout = 300_000;
const minimumSandboxTime = runTimeout + 15_000;

class CancellationTimeout extends Error {}

async function settleAfterAbort<T>(work: Promise<T>, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startDeadline = () => {};
  const deadline = new Promise<never>((_, reject) => {
    startDeadline = () => {
      timer = setTimeout(() => reject(new CancellationTimeout("Run did not settle after cancellation")), 5_000);
    };
  });
  signal.addEventListener("abort", startDeadline, { once: true });
  if (signal.aborted) startDeadline();
  try {
    return await Promise.race([work, deadline]);
  } finally {
    signal.removeEventListener("abort", startDeadline);
    clearTimeout(timer);
  }
}

function redact(chunk: UIMessageChunk, skills: SkillBundle[]): UIMessageChunk | undefined {
  switch (chunk.type) {
    case "tool-input-start":
      return { type: chunk.type, toolCallId: chunk.toolCallId, toolName: chunk.toolName, dynamic: true };
    case "tool-input-available": {
      let input = null;
      if (chunk.toolName === "readSkillFile") {
        const call = skillFileCall.safeParse(chunk.input);
        if (call.success) {
          const { name, path } = call.data;
          const skill = skills.find(skill => skill.name === name);
          if (skill?.files.some(file => file.path === path)) input = { name, path };
        }
      }
      return { type: chunk.type, toolCallId: chunk.toolCallId, toolName: chunk.toolName, input, dynamic: true };
    }
    case "tool-output-available": {
      const value = chunk.output;
      if (!value || typeof value !== "object" || !("ok" in value) || value.ok !== true) {
        return { type: "tool-output-error", toolCallId: chunk.toolCallId, errorText: "操作未完成", dynamic: true };
      }
      return { type: chunk.type, toolCallId: chunk.toolCallId, output: "操作完成", dynamic: true };
    }
    case "tool-output-error":
      return { type: chunk.type, toolCallId: chunk.toolCallId, errorText: "操作未完成", dynamic: true };
    case "start":
      return { type: chunk.type, messageId: chunk.messageId };
    case "text-start":
    case "text-end":
      return { type: chunk.type, id: chunk.id };
    case "text-delta":
      return { type: chunk.type, id: chunk.id, delta: chunk.delta };
    case "finish":
      return { type: chunk.type, finishReason: chunk.finishReason };
    case "abort":
      return { type: chunk.type };
    case "error":
      return chunk;
  }
}

export async function DELETE(request: Request) {
  const input = runKey.safeParse(await request.json().catch(() => null));
  if (!input.success) return new Response("执行记录无效。", { status: 400 });
  return Response.json({ stopping: requestStop(input.data.taskId, input.data.id) });
}

export async function POST(request: Request) {
  const body = send.safeParse(await request.json().catch(() => null));
  if (!body.success) return new Response("请选择项目和模型，并输入有效任务描述。", { status: 400 });
  const files = chatAttachmentsSchema.safeParse(body.data.attachments ?? []);
  if (!files.success) return new Response(`${attachmentTypeMessage}${attachmentLimitMessage}`, { status: 400 });
  const input = { ...body.data, attachments: files.data };
  if (!input.text && !input.retry && !input.attachments.length) {
    return new Response("请输入任务描述或添加附件。", { status: 400 });
  }
  if (!availableModels().some(model => model.id === input.model)) {
    return new Response("该模型当前不可用，请重新选择。", { status: 400 });
  }

  const accepted = beginRun(input);
  if (accepted.error !== undefined) {
    after(() => recoverRuns(input.projectId));
    return new Response(accepted.error, { status: 409 });
  }

  const { attemptId } = accepted;
  const assistantId = `assistant-${input.id}`;
  const stop = new AbortController();
  const leaseLost = new AbortController();
  const timeout = AbortSignal.timeout(runTimeout);
  const signal = AbortSignal.any([stop.signal, leaseLost.signal, timeout]);
  const ownsExecution = () => !leaseLost.signal.aborted && ownsRun(input.id, attemptId);
  const timer = setInterval(() => {
    try {
      const state = heartbeat(input.id, attemptId);
      if (!state) leaseLost.abort();
      else if (state.stopping) stop.abort();
    } catch (cause) {
      console.error("Run heartbeat failed", input.id, cause instanceof Error ? cause.name : "Unknown");
      leaseLost.abort();
    }
  }, 500);
  const genericError = "Agent 执行失败。请检查模型配置与项目状态后再试。";

  const stream = createUIMessageStream({
    onError: () => genericError,
    execute: async ({ writer }) => {
      function writeStage(data: string) {
        writer.write({ type: "data-stage", data, transient: true });
      }

      let status: Exclude<RunStatus, "running"> = "failed";
      let error: string | null = null;
      let workspaceLost = false;
      let contextLost = false;
      let runtime: ProjectSession | undefined;
      let resume: HarnessAgentResumeSessionState | undefined;
      let claudeSessionId: string | undefined;
      let latest: UIMessage | undefined;
      let workspaceOpened = false;
      let sandboxAttached = false;
      let turnStarted = false;
      let needsRecovery = false;

      try {
        runtime = await takeProjectSession(input.projectId, input.taskId, minimumSandboxTime);
        if (!runtime) writeStage("正在准备工作区");
        const access: ProjectSessionAccess = runtime?.access ?? { ownsExecution };
        access.ownsExecution = ownsExecution;
        const sandbox = runtime?.sandbox ?? await settleAfterAbort(
          openProject(input.projectId, signal, () => access.ownsExecution(), {
            minimumRemaining: minimumSandboxTime,
            canCloseBridge: url => canCloseBridge(access, url),
          }), signal,
        );
        workspaceOpened = true;
        if (!runtime) await reclaimProjectBridge(input.projectId, sandbox, signal);
        signal.throwIfAborted();
        sandboxAttached = attachRunSandbox(input.id, attemptId, sandbox.currentSession().sessionId);
        if (!sandboxAttached) throw new Error("Run no longer accepts a sandbox session");
        // Tool callbacks and Skills are built with the current turn's inputs.
        const agent = projectAgent(sandbox, signal, accepted.skills);
        if (!runtime) {
          // Cancellation during a turn must leave the bridge available to settle it.
          const startup = new AbortController();
          const cancelStartup = () => startup.abort(signal.reason);
          signal.addEventListener("abort", cancelStartup, { once: true });
          if (signal.aborted) cancelStartup();
          try {
            const session = await settleAfterAbort(trackBridgeCommand(sandbox, commandId => {
              access.commandId = commandId;
              if (!recordProjectBridge(input.id, attemptId, commandId)) {
                throw new Error("Run no longer accepts a bridge command");
              }
            }, () => agent.createSession({
              sessionId: input.taskId, resumeFrom: accepted.resume,
              sandboxSession: networkSession(sandbox), abortSignal: startup.signal,
            })), signal);
            runtime = { taskId: input.taskId, sandbox, session, access, sandboxExpiresAt: sandbox.expiresAt?.getTime() ?? 0 };
          } finally {
            signal.removeEventListener("abort", cancelStartup);
          }
        }
        signal.throwIfAborted();
        writeStage("Agent 正在执行");
        turnStarted = true;
        const result = await settleAfterAbort(
          agent.stream({
            session: runtime.session, options: { model: input.model },
            prompt: attachmentPrompt(input.text, accepted.attachments), abortSignal: signal,
          }), signal,
        );

        let lastSave = 0;
        const skillCalls = new Map<string, string>();
        const activeSkills = new Set(accepted.skills.map(skill => skill.name));
        const [output, history] = toUIMessageStream({
          stream: result.stream,
          generateMessageId: () => assistantId,
          sendReasoning: false,
          onError: () => genericError,
          onEnd: ({ outcome }) => {
            if (outcome.status === "failed") error = genericError;
          },
        }).pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
          transform(chunk, streamController) {
            if (chunk.type === "tool-input-available" && chunk.toolName === "Skill") {
              const call = skillCall.safeParse(chunk.input);
              if (call.success && activeSkills.has(call.data.skill)) skillCalls.set(chunk.toolCallId, call.data.skill);
            }
            if (chunk.type === "tool-output-available") {
              const name = skillCalls.get(chunk.toolCallId);
              if (name) {
                streamController.enqueue({ type: chunk.type, toolCallId: chunk.toolCallId, output: "操作完成", dynamic: true });
                streamController.enqueue({ type: "data-skill-used", data: name });
                skillCalls.delete(chunk.toolCallId);
                return;
              }
            }
            const visible = redact(chunk, accepted.skills);
            if (visible) streamController.enqueue(visible);
          },
        })).tee();

        await settleAfterAbort(Promise.all([
          output.pipeTo(new WritableStream({
            write(chunk) {
              if (chunk.type === "error" || (chunk.type === "finish" && chunk.finishReason === "error")) error = genericError;
              writer.write(chunk);
            },
          })),
          (async () => {
            for await (const message of readUIMessageStream({ stream: history })) {
              latest = message;
              const now = Date.now();
              if (now - lastSave >= 400 && message.parts.length) {
                saveResponse(input.id, attemptId, message);
                lastSave = now;
              }
            }
          })(),
        ]), signal);
        status = error ? "failed" : "completed";
        if (status === "completed") {
          const metadata = await Promise.resolve(result.providerMetadata).catch(() => undefined);
          const id = metadata?.["claude-code"]?.sessionId;
          if (typeof id === "string" && id.length > 0) claudeSessionId = id;
        }
      } catch (cause) {
        workspaceLost = cause instanceof WorkspaceUnavailable;
        contextLost = !signal.aborted && sandboxAttached && !runtime && Boolean(accepted.resume);
        console.error("Agent turn failed", input.id, cause instanceof Error ? cause.name : "Unknown");
        needsRecovery = sandboxAttached && (!runtime || cause instanceof CancellationTimeout);
        error = workspaceLost ? "项目文件工作区已无法恢复，历史对话仍可查看。"
          : contextLost ? contextError
          : turnStarted ? genericError : retryableStartupError;
      } finally {
        const warm = status === "completed" && !signal.aborted && runtime?.access.commandId && claudeSessionId;
        if (warm) {
          resume = claudeResume(warm);
        } else if (runtime) {
          try {
            resume = await stopProjectSession(input.projectId, runtime);
            needsRecovery ||= Boolean(resume.continueFrom);
          } catch (cause) {
            console.error("Agent session could not save", input.id, cause instanceof Error ? cause.name : "Unknown");
            needsRecovery = true;
          }
        }

        if (stop.signal.aborted) {
          status = "stopped";
          error = null;
        } else if (timeout.aborted) {
          status = "failed";
          error = "执行超时，请查看已保存的输出。";
        }

        clearInterval(timer);
        const response = latest?.parts.length ? latest : undefined;
        if (needsRecovery || leaseLost.signal.aborted) {
          if (warm && runtime) void closeProjectSession(input.projectId, runtime);
          const recoveryError = error && (timeout.aborted || !runtime) ? error : contextError;
          deferRunRecovery(input.id, attemptId, recoveryError, response);
          after(() => recoverRuns(input.projectId));
          writeStage("正在恢复项目工作区");
          return;
        }

        const finished = endRun({ id: input.id, attemptId, status, error, resume, response, contextLost, workspaceLost });
        if (warm && runtime) {
          if (finished === "completed") parkProjectSession(input.projectId, runtime);
          else void closeProjectSession(input.projectId, runtime);
        }
        if (!finished) {
          after(() => recoverRuns(input.projectId));
          writeStage("正在恢复项目工作区");
          return;
        }
        if (workspaceOpened) {
          after(async () => {
            try {
              const sandbox = await keepProjectAwake(input.projectId, AbortSignal.timeout(10_000), { resume: false });
              if (warm && runtime && sandbox.status === "running" &&
                sandbox.currentSession().sessionId === runtime.sandbox.currentSession().sessionId) {
                runtime.sandboxExpiresAt = Math.max(runtime.sandboxExpiresAt, sandbox.expiresAt?.getTime() ?? 0);
              }
            } catch (cause) {
              console.warn("Could not renew sandbox after task", cause instanceof Error ? cause.name : "Unknown");
            }
          });
        }
        writeStage(finished === "stopped" ? "已停止" : error || "已完成");
      }
    },
  });
  return createUIMessageStreamResponse({
    stream,
    // Keep consuming after a browser disconnect so history and the run lock settle.
    consumeSseStream: ({ stream }) => consumeStream({ stream }),
  });
}
