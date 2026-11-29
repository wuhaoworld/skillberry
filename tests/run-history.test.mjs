import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { Sandbox } from "@vercel/sandbox";
import { isolateProjectRun, openProject } from "../lib/server/environment.ts";

const directory = mkdtempSync(join(tmpdir(), "skillberry-tests-"));
process.env.SKILLBERRY_DATA_DIR = directory;
const store = await import("../lib/server/store.ts");
after(() => rmSync(directory, { recursive: true, force: true }));

function createRun(text = "测试任务") {
  const projectId = randomUUID();
  const lease = store.beginProject(projectId, "测试项目");
  store.endProject(projectId, lease, "ready");
  return { id: randomUUID(), taskId: randomUUID(), projectId, model: "test", text };
}

function assistant(text) {
  return { id: "assistant", role: "assistant", parts: [{ type: "text", text }] };
}

function complete(run, attemptId, fields = {}) {
  return store.endRun({
    id: run.id, attemptId, status: "completed", error: null, contextLost: false, workspaceLost: false, ...fields,
  });
}

test("an expired attempt cannot renew, and the project stays locked through recovery", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const first = createRun();
  const second = { ...first, id: randomUUID(), taskId: randomUUID() };
  const { attemptId } = store.beginRun(first);
  assert.equal(store.attachRunSandbox(first.id, attemptId, "original-session"), true);
  store.saveResponse(first.id, attemptId, assistant("已保存"));
  assert.ok(store.beginRun(second).error);

  t.mock.timers.tick(90_001);
  assert.equal(store.heartbeat(first.id, attemptId), undefined);
  assert.equal(complete(first, attemptId, { response: assistant("迟到输出") }), undefined);
  assert.equal(store.getTaskHistory(first.taskId).task.recovering, true);
  assert.ok(store.beginRun(second).error);
  assert.equal(store.projectIsReady(first.projectId), false);
  const [staleRecovery] = store.claimRunRecoveries(first.projectId);
  assert.equal(staleRecovery.sandboxSessionId, "original-session");
  assert.deepEqual(store.claimRunRecoveries(first.projectId), []);
  assert.ok(store.beginRun(second).error);

  t.mock.timers.tick(15_001);
  const [recovery] = store.claimRunRecoveries(first.projectId);
  assert.equal(store.ownsRunRecovery(staleRecovery), false);
  assert.equal(store.finishRunRecovery(staleRecovery, false), false);
  assert.equal(store.finishRunRecovery(recovery, false), true);
  const history = store.getTaskHistory(first.taskId);
  assert.equal(history.task.status, "failed");
  assert.equal(history.task.contextLost, true);
  assert.deepEqual(history.runs[0].messages[1], assistant("已保存"));
  assert.ok(store.beginRun(second).attemptId);
});

test("retry fences the old attempt and stop saves output and the terminal status together", () => {
  const run = createRun();
  const first = store.beginRun(run);
  assert.equal(complete(run, first.attemptId, { status: "failed", error: store.retryableStartupError }), "failed");
  const retry = store.beginRun({ ...run, retry: true });
  assert.ok(retry.attemptId);
  assert.notEqual(retry.attemptId, first.attemptId);
  assert.equal(store.heartbeat(run.id, first.attemptId), undefined);
  assert.equal(store.attachRunSandbox(run.id, first.attemptId, "stale-session"), false);
  store.saveResponse(run.id, first.attemptId, assistant("迟到输出"));
  assert.equal(store.getTaskHistory(run.taskId).runs[0].messages.length, 1);
  assert.equal(complete(run, first.attemptId), undefined);

  assert.equal(store.requestStop(run.taskId, run.id), true);
  const resume = { test: "resume" };
  assert.equal(complete(run, retry.attemptId, { response: assistant("最终输出"), resume }), "stopped");
  const history = store.getTaskHistory(run.taskId);
  assert.equal(history.task.status, "stopped");
  assert.equal(history.task.stopping, false);
  assert.deepEqual(history.runs[0].messages[1], assistant("最终输出"));
  const next = store.beginRun({ ...run, id: randomUUID() });
  assert.deepEqual(next.resume, resume);
});

test("attachment-only turns preserve file order and retry with the original attachments", () => {
  const run = createRun("");
  const attachments = [
    { filename: "OKR.md", mediaType: "text/plain", data: Buffer.from("# OKR").toString("base64") },
    { filename: "notes.txt", mediaType: "text/plain", data: Buffer.from("notes").toString("base64") },
  ];
  const first = store.beginRun({ ...run, attachments });
  assert.deepEqual(first.attachments, attachments);
  assert.equal(complete(run, first.attemptId, { status: "failed", error: store.retryableStartupError }), "failed");
  const history = store.getTaskHistory(run.taskId);
  assert.equal(history.task.title, "OKR.md");
  assert.deepEqual(history.runs[0].messages[0].parts, attachments.map((file, position) => ({
    type: "file",
    filename: file.filename,
    mediaType: file.mediaType,
    url: `/api/tasks/${run.taskId}/attachments/${run.id}/${position}`,
  })));
  assert.deepEqual({ ...store.getRunAttachment(run.taskId, run.id, 0) }, attachments[0]);
  assert.equal(store.getRunAttachment(randomUUID(), run.id, 0), undefined);

  const retry = store.beginRun({ ...run, retry: true });
  assert.ok(retry.attemptId);
  assert.deepEqual(retry.attachments.map(file => ({ ...file })), attachments);
});

test("recovery waits for shutdown and never stops a replacement session", async t => {
  let sessionId = "original";
  let status = "running";
  let stops = 0;
  t.mock.method(Sandbox, "get", async options => {
    assert.equal(options.resume, false);
    return { currentSession: () => ({
      sessionId, status, stop: async () => {
        stops += 1;
        return { session: { status: "stopping" } };
      },
    }) };
  });
  assert.equal(await isolateProjectRun("project", "original", () => true), "pending");
  status = "snapshotting";
  assert.equal(await isolateProjectRun("project", "original", () => true), "pending");
  status = "stopped";
  assert.equal(await isolateProjectRun("project", "original", () => true), "isolated");
  sessionId = "replacement";
  status = "running";
  assert.equal(await isolateProjectRun("project", "original", () => true), "isolated");
  assert.equal(stops, 1);
});

test("an opened run disallows transparent Sandbox resumes", async t => {
  let sandboxFetch;
  t.mock.method(Sandbox, "get", async options => {
    sandboxFetch = options.fetch;
    return {
      currentSession: () => ({ runCommand: async () => ({ exitCode: 0 }) }),
      timeout: 30 * 60_000,
    };
  });
  await openProject("project", new AbortController().signal, () => true);
  await assert.rejects(
    sandboxFetch("https://example.invalid/v2/sandboxes/project?resume=true"),
    /no longer has access/,
  );
});

test("a retired run cannot replace or clear the current project's bridge", () => {
  const first = createRun();
  const { attemptId: firstAttempt } = store.beginRun(first);
  assert.equal(store.recordProjectBridge(first.id, firstAttempt, "unattached"), false);
  assert.equal(store.attachRunSandbox(first.id, firstAttempt, "sandbox-session"), true);
  assert.equal(store.recordProjectBridge(first.id, firstAttempt, "first-bridge"), true);
  complete(first, firstAttempt);
  assert.deepEqual({ ...store.projectBridge(first.projectId) }, {
    sandboxSessionId: "sandbox-session", commandId: "first-bridge",
  });

  const second = { ...first, id: randomUUID() };
  const { attemptId: secondAttempt } = store.beginRun(second);
  assert.equal(store.attachRunSandbox(second.id, secondAttempt, "sandbox-session"), true);
  assert.equal(store.recordProjectBridge(second.id, secondAttempt, "second-bridge"), true);
  assert.equal(store.recordProjectBridge(first.id, firstAttempt, "obsolete-bridge"), false);
  store.forgetProjectBridge(first.projectId, "first-bridge");
  assert.equal(store.projectBridge(first.projectId).commandId, "second-bridge");
});

test("history returns the latest page, older pages, and only changed or newly added rounds", () => {
  const run = createRun();
  for (let index = 0; index < 23; index += 1) {
    const next = { ...run, id: randomUUID(), text: String(index) };
    const { attemptId } = store.beginRun(next);
    complete(next, attemptId);
  }

  const latest = store.getTaskHistory(run.taskId);
  assert.equal(latest.runs.length, 20);
  assert.equal(latest.hasMore, true);
  assert.equal(latest.runs[0].messages[0].parts[0].text, "3");
  const older = store.getTaskHistory(run.taskId, { before: latest.runs[0].cursor });
  assert.equal(older.runs.length, 3);
  assert.equal(older.hasMore, false);

  const last = latest.runs.at(-1);
  assert.deepEqual(store.getTaskHistory(run.taskId, { since: last.cursor, revision: last.revision }).runs, []);
  const next = { ...run, id: randomUUID() };
  const { attemptId } = store.beginRun(next);
  const started = store.getTaskHistory(run.taskId, { since: last.cursor, revision: last.revision });
  assert.equal(started.task.status, "running");
  assert.equal(started.runs.length, 1);
  store.saveResponse(next.id, attemptId, assistant("部分输出"));
  const cursor = { since: started.runs[0].cursor, revision: started.runs[0].revision };
  const changed = store.getTaskHistory(run.taskId, cursor);
  assert.equal(changed.runs.length, 1);
  assert.deepEqual(changed.runs[0].messages[1], assistant("部分输出"));
  complete(next, attemptId);
  const finished = store.getTaskHistory(run.taskId, { ...cursor, revision: changed.runs[0].revision });
  assert.equal(finished.task.status, "completed");
  assert.deepEqual(finished.runs, []);
});
