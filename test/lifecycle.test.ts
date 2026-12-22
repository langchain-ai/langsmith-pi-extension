import { expect, it, vi } from "vitest";
import extension from "../src/index";
import { replayExtension } from "./utils/replay";
import { mockClient } from "./utils/mock_client";
import { decodeBody, toolCallsRecording } from "./utils/recording";

vi.stubEnv("TRACE_TO_LANGSMITH", "true");

type PostedRun = { name: string; run_type: string };
type RunPatch = { end_time?: number; error?: string };

const recordingLines = async () => (await toolCallsRecording()).trim().split("\n");

const eventName = (line: string) => JSON.parse(line)[1] as string;

const cutAfterFirst = async (lastEvent: string, ...endings: string[]) => {
  const lines = await recordingLines();
  const cut = lines.findIndex((line) => eventName(line) === lastEvent);
  const endingLines = endings.map((ending) => lines.find((line) => eventName(line) === ending)!);
  return [...lines.slice(0, cut + 1), ...endingLines].join("\n");
};

const replayRuns = async (recording: string) => {
  const { client, callSpy } = mockClient();
  await replayExtension((pi) => extension(pi, { client }), recording);
  await client.awaitPendingTraceBatches();

  const posted = new Map<string, PostedRun>();
  const patches = new Map<string, RunPatch[]>();
  for (const call of callSpy.mock.calls as unknown[][]) {
    const [url, init] = call.slice(-2) as [string, { method?: string; body?: unknown }];
    const path = new URL(url).pathname;
    if (init.method === "POST" && path.endsWith("/runs")) {
      const run = JSON.parse(decodeBody(init.body));
      posted.set(run.id, { name: run.name, run_type: run.run_type });
    } else if (init.method === "PATCH") {
      const id = path.split("/").at(-1)!;
      patches.set(id, [...(patches.get(id) ?? []), JSON.parse(decodeBody(init.body))]);
    }
  }

  const patchesOf = (match: (run: PostedRun) => boolean) => {
    const [id] = [...posted].find(([, run]) => match(run))!;
    return patches.get(id) ?? [];
  };
  return { posted, patches, patchesOf };
};

const isTool = (run: PostedRun) => run.run_type === "tool";
const isLlm = (run: PostedRun) => run.run_type === "llm";
const isTurn = (run: PostedRun) => run.name.startsWith("Pi turn");

const expectEveryRunClosedOnce = (
  posted: Map<string, PostedRun>,
  patches: Map<string, RunPatch[]>,
) => {
  for (const [id, run] of posted) {
    const runPatches = patches.get(id) ?? [];
    expect(runPatches, `${run.run_type} ${run.name}`).toHaveLength(1);
    expect(runPatches[0].end_time).toBeDefined();
  }
};

it("closes each run once in a full session", async () => {
  const { posted, patches } = await replayRuns(await toolCallsRecording());
  expect(posted.size).toBeGreaterThan(0);
  expectEveryRunClosedOnce(posted, patches);
});

it("closes open tool and turn runs as failed on session shutdown", async () => {
  const { posted, patches, patchesOf } = await replayRuns(
    await cutAfterFirst("tool_execution_start", "session_shutdown"),
  );
  expectEveryRunClosedOnce(posted, patches);
  expect(patchesOf(isTool)[0].error).toBe("Pi session shut down before tool_execution_end");
  expect(patchesOf(isTurn)[0].error).toBe("Pi session shut down before turn_end");
});

it("closes an open LLM run as failed on session shutdown", async () => {
  const { posted, patches, patchesOf } = await replayRuns(
    await cutAfterFirst("before_provider_request", "session_shutdown"),
  );
  expectEveryRunClosedOnce(posted, patches);
  expect(patchesOf(isLlm)[0].error).toBe("Pi session shut down before LLM message finalized");
});

it("starts and fails an LLM request still waiting for its turn on session shutdown", async () => {
  const { posted, patches } = await replayRuns(
    await cutAfterFirst("tool_execution_end", "before_provider_request", "session_shutdown"),
  );
  const [waitingLlmId] = [...posted].filter(([, run]) => isLlm(run)).at(-1)!;
  expect(patches.get(waitingLlmId)).toEqual([
    expect.objectContaining({ error: "Pi session shut down before LLM message finalized" }),
  ]);
});

it("closes open tool and turn runs as failed when the run ends", async () => {
  const { patchesOf } = await replayRuns(await cutAfterFirst("tool_execution_start", "agent_end"));
  expect(patchesOf(isTool)).toEqual([
    expect.objectContaining({ error: "Pi run ended before tool_execution_end" }),
  ]);
  expect(patchesOf(isTurn)).toEqual([
    expect.objectContaining({ error: "Pi run ended before turn_end" }),
  ]);
});

it("closes open tool and turn runs as failed when a new prompt replaces the run", async () => {
  const { posted, patches, patchesOf } = await replayRuns(
    await cutAfterFirst("tool_execution_start", "before_agent_start"),
  );
  const [newRootId] = [...posted].filter(([, run]) => run.name === "Pi agent run").at(-1)!;
  expect(patches.get(newRootId)).toBeUndefined();
  posted.delete(newRootId);
  expectEveryRunClosedOnce(posted, patches);
  expect(patchesOf(isTool)[0].error).toBe("Pi run replaced by a new run before tool_execution_end");
  expect(patchesOf(isTurn)[0].error).toBe("Pi run replaced by a new run before turn_end");
});
