import { expect, it, vi } from "vitest";
import * as fs from "node:fs";
import extension from "../src/index";
import { replayExtension } from "./utils/replay";
import { mockClient } from "./utils/mock_client";

vi.stubEnv("TRACE_TO_LANGSMITH", "true");

function decodeBody(body: unknown): Record<string, unknown> {
  if (typeof body === "string") return JSON.parse(body);
  return JSON.parse(new TextDecoder().decode(body as Uint8Array));
}

function collectRunLifecycle(calls: unknown[][]) {
  const posted = new Map<string, { name: string; run_type: string }>();
  const patches = new Map<string, Array<Record<string, unknown>>>();

  for (const call of calls) {
    const [url, init] = call.slice(-2) as [string, { method?: string; body?: unknown }];
    const method = (init?.method ?? "GET").toUpperCase();
    const pathname = new URL(url).pathname;
    const body = decodeBody(init?.body);

    if (method === "POST" && (pathname === "/runs" || pathname === "/api/v1/runs")) {
      posted.set(String(body.id), {
        name: String(body.name),
        run_type: String(body.run_type),
      });
    } else if (
      method === "PATCH" &&
      (pathname.startsWith("/runs/") || pathname.startsWith("/api/v1/runs/"))
    ) {
      const id = pathname.split("/").at(-1)!;
      const list = patches.get(id) ?? [];
      list.push(body);
      patches.set(id, list);
    }
  }

  return { posted, patches };
}

it("does not re-patch completed turn runs on agent_end", async () => {
  const { client, callSpy } = mockClient();

  await replayExtension(
    (pi) => extension(pi, { client }),
    await fs.promises.readFile(
      new URL("./recordings/anthropic-tool-calls.jsonl", import.meta.url),
      "utf-8",
    ),
  );

  await client.awaitPendingTraceBatches();
  const { posted, patches } = collectRunLifecycle(callSpy.mock.calls);

  expect(posted.size).toBeGreaterThan(0);
  for (const [id, info] of posted) {
    const runPatches = patches.get(id) ?? [];
    expect(runPatches, `${info.run_type}:${info.name} patch count`).toHaveLength(1);
  }
});

it("closes open tool and turn runs on session_shutdown", async () => {
  const lines = (
    await fs.promises.readFile(
      new URL("./recordings/anthropic-tool-calls.jsonl", import.meta.url),
      "utf-8",
    )
  )
    .trim()
    .split("\n");
  const toolStartIdx = lines.findIndex((line) => JSON.parse(line)[1] === "tool_execution_start");
  const shutdownLine = lines.find((line) => JSON.parse(line)[1] === "session_shutdown")!;
  const truncated = [...lines.slice(0, toolStartIdx + 1), shutdownLine].join("\n");

  const { client, callSpy } = mockClient();
  await replayExtension((pi) => extension(pi, { client }), truncated);
  await client.awaitPendingTraceBatches();

  const { posted, patches } = collectRunLifecycle(callSpy.mock.calls);
  expect(posted.size).toBe(4);
  for (const [id, info] of posted) {
    const runPatches = patches.get(id) ?? [];
    expect(runPatches, `${info.run_type}:${info.name} closed on shutdown`).toHaveLength(1);
    expect(runPatches[0]?.end_time).toBeDefined();
  }
  const toolId = [...posted.entries()].find(([, info]) => info.run_type === "tool")?.[0]!;
  expect(patches.get(toolId)?.[0]?.error).toBe("Pi session shut down before tool_execution_end");
});

it("closes open child runs when a new before_agent_start replaces an active run", async () => {
  const lines = (
    await fs.promises.readFile(
      new URL("./recordings/anthropic-tool-calls.jsonl", import.meta.url),
      "utf-8",
    )
  )
    .trim()
    .split("\n");
  const toolStartIdx = lines.findIndex((line) => JSON.parse(line)[1] === "tool_execution_start");
  const startLine = lines.find((line) => JSON.parse(line)[1] === "before_agent_start")!;
  const truncated = [...lines.slice(0, toolStartIdx + 1), startLine].join("\n");

  const { client, callSpy } = mockClient();
  await replayExtension((pi) => extension(pi, { client }), truncated);
  await client.awaitPendingTraceBatches();

  const { posted, patches } = collectRunLifecycle(callSpy.mock.calls);
  expect(posted.size).toBe(5);
  const postedEntries = [...posted.entries()];
  const replacementRootId = postedEntries.at(-1)![0];

  for (const [id, info] of postedEntries) {
    if (id === replacementRootId) continue;
    const runPatches = patches.get(id) ?? [];
    expect(runPatches, `${info.run_type}:${info.name} closed on replacement`).toHaveLength(1);
    expect(runPatches[0]?.end_time).toBeDefined();
  }
  const toolId = postedEntries.find(([, info]) => info.run_type === "tool")?.[0]!;
  expect(patches.get(toolId)?.[0]?.error).toBe("Trace replaced by a new Pi run");
});
