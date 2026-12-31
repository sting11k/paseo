import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AcpSessionObserverEvent } from "@getpaseo/plugin/server/acp";
import { afterEach, describe, expect, it } from "vitest";
import { createAntigravitySubagentObserver } from "./subagents.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTranscript(sessionId: string, lines: Record<string, unknown>[]) {
  const appDataDir = await mkdtemp(path.join(tmpdir(), "agy-cp-"));
  dirs.push(appDataDir);
  const file = path.join(
    appDataDir,
    "brain",
    sessionId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
  return { appDataDir, file };
}

describe("Antigravity root CHECKPOINT compaction emission", () => {
  it("skips historical checkpoints on history=skip and emits live DONE checkpoints synchronously on onToolCall and onTurnEnd", async () => {
    const sessionId = "conv-skip-1";
    const { appDataDir, file } = await makeTranscript(sessionId, [
      { step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-26T00:00:00Z" },
    ]);
    const events: AcpSessionObserverEvent[] = [];
    const observer = createAntigravitySubagentObserver({
      sessionId: "paseo-sess-1",
      nativeSessionId: sessionId,
      cwd: appDataDir,
      history: "skip",
      launch: { command: "agy", args: ["acp", "--app-data-dir", appDataDir], env: {} },
      emit: (event) => events.push(event),
    })!;
    await observer.onReady?.();
    expect(events).toEqual([]);

    // RUNNING checkpoint must not emit.
    appendFileSync(
      file,
      `${JSON.stringify({ step_index: 5, type: "CHECKPOINT", status: "RUNNING" })}\n`,
    );
    observer.onToolCall?.({
      id: "tc-1",
      name: "read_file",
      status: "completed",
      input: {},
      output: null,
    });
    expect(events).toEqual([]);

    // Live DONE checkpoint emitted synchronously during onToolCall.
    appendFileSync(
      file,
      `${JSON.stringify({ step_index: 5, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-26T00:01:00Z" })}\n`,
    );
    observer.onToolCall?.({
      id: "tc-2",
      name: "read_file",
      status: "completed",
      input: {},
      output: null,
    });
    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-1",
        timestamp: "2026-12-26T00:01:00Z",
        item: { type: "compaction", id: "checkpoint:5", status: "completed" },
      },
    ]);

    // End-of-turn DONE checkpoint emitted synchronously in onTurnEnd without duplicate of step 5.
    appendFileSync(
      file,
      `${JSON.stringify({ step_index: 9, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-26T00:02:00Z" })}\n`,
    );
    observer.onTurnEnd?.({ turnId: "t-1", state: "completed" });
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({
      type: "timeline.item",
      sessionId: "paseo-sess-1",
      timestamp: "2026-12-26T00:02:00Z",
      item: { type: "compaction", id: "checkpoint:9", status: "completed" },
    });

    await observer.onClose?.();
  });

  it("replays historical DONE checkpoints on history=replay", async () => {
    const sessionId = "conv-replay-1";
    const { appDataDir } = await makeTranscript(sessionId, [
      { step_index: 2, type: "CHECKPOINT", status: "RUNNING" },
      { step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-26T00:05:00Z" },
      { step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-26T00:05:01Z" },
    ]);
    const events: AcpSessionObserverEvent[] = [];
    const observer = createAntigravitySubagentObserver({
      sessionId: "paseo-sess-2",
      nativeSessionId: sessionId,
      cwd: appDataDir,
      history: "replay",
      launch: { command: "agy", args: ["acp", "--app-data-dir", appDataDir], env: {} },
      emit: (event) => events.push(event),
    })!;
    await observer.onReady?.();
    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-2",
        timestamp: "2026-12-26T00:05:00Z",
        item: { type: "compaction", id: "checkpoint:2", status: "completed" },
      },
    ]);
    await observer.onClose?.();
  });

  it("seeds emittedCheckpoints on history=skip so transcript rewrite never replays old checkpoints and deduplicates missing step_index by timestamp", async () => {
    const sessionId = "conv-skip-rewrite-1";
    const { appDataDir, file } = await makeTranscript(sessionId, [
      { step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-26T00:00:00Z" },
      { step_index: 2, type: "USER_INPUT", status: "DONE" },
    ]);
    const events: AcpSessionObserverEvent[] = [];
    const observer = createAntigravitySubagentObserver({
      sessionId: "paseo-sess-3",
      nativeSessionId: sessionId,
      cwd: appDataDir,
      history: "skip",
      launch: { command: "agy", args: ["acp", "--app-data-dir", appDataDir], env: {} },
      emit: (event) => events.push(event),
    })!;
    await observer.onReady?.();

    // Rewrite file smaller with the old step_index:1 checkpoint still present + duplicate missing-step_index DONE lines.
    await writeFile(
      file,
      `${[
        { step_index: 1, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-26T00:00:00Z" },
        { type: "CHECKPOINT", status: "RUNNING", created_at: "2026-12-26T00:10:00Z" },
        { type: "CHECKPOINT", status: "DONE", created_at: "2026-12-26T00:10:00Z" },
        { type: "CHECKPOINT", status: "DONE", created_at: "2026-12-26T00:10:00Z" },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n")}\n`,
      "utf8",
    );
    observer.onTurnEnd?.({ turnId: "t-2", state: "completed" });
    expect(events).toEqual([
      {
        type: "timeline.item",
        sessionId: "paseo-sess-3",
        timestamp: "2026-12-26T00:10:00Z",
        item: { type: "compaction", id: "checkpoint:at:2026-12-26T00:10:00Z", status: "completed" },
      },
    ]);
    await observer.onClose?.();
  });
});
