import { expect, it, vi } from "vitest";
import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../src/index";
import { replayExtension } from "./utils/replay";
import { mockClient } from "./utils/mock_client";

const recording = () =>
  fs.promises.readFile(
    new URL("./recordings/anthropic-tool-calls.jsonl", import.meta.url),
    "utf-8",
  );

const wire = async (
  client: ReturnType<typeof mockClient>["client"],
  callSpy: ReturnType<typeof mockClient>["callSpy"],
) => {
  await client.awaitPendingTraceBatches();
  return (callSpy.mock.calls as unknown[][])
    .map((call) => {
      const [, fetchArgs] = call.slice(-2) as [string, { body: unknown }];
      return typeof fetchArgs.body === "string"
        ? fetchArgs.body
        : new TextDecoder().decode(fetchArgs.body as Uint8Array);
    })
    .join("\n");
};

it("sends no prompt, tool or reply content when muted by config", async () => {
  const { client, callSpy } = mockClient();
  await replayExtension(
    (pi) => extension(pi, { client, config: { enabled: true, defaultMuted: true } }),
    await recording(),
  );
  const sent = await wire(client, callSpy);
  expect(sent).toContain("content omitted because tracing is muted");
  expect(sent).toContain('"ls_tracing_mode":"metadata"');
  expect(sent).toContain("usage_metadata");
  expect(sent).not.toContain("src/config.ts");
});

const runWithCommands = async (enabled: boolean, commands: string[]) => {
  const { client, callSpy } = mockClient();
  const notify = vi.fn();
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
  await replayExtension(
    async (pi) => {
      const api = {
        ...pi,
        registerCommand: (_: string, options: { handler: typeof handler }) => {
          handler = options.handler;
        },
      } as unknown as ExtensionAPI;
      await extension(api, { client, config: { enabled } });
      for (const command of commands) {
        await handler!(command, { ui: { setStatus: vi.fn(), notify } });
      }
    },
    await recording(),
  );
  return { sent: await wire(client, callSpy), notify };
};

it("mutes new runs from the /langsmith-tracing command", async () => {
  const { sent, notify } = await runWithCommands(true, ["mute"]);
  expect(notify).toHaveBeenCalledWith(expect.stringMatching(/^LangSmith tracing muted/), "info");
  expect(sent).not.toContain("src/config.ts");
});

it("sends full content again after unmute", async () => {
  const { sent } = await runWithCommands(true, ["mute", "unmute"]);
  expect(sent).toContain("src/config.ts");
});

it("only warns when mute is used with tracing disabled", async () => {
  const { notify } = await runWithCommands(false, ["mute"]);
  expect(notify).toHaveBeenCalledWith(
    expect.stringMatching(/^LangSmith tracing is disabled/),
    "warning",
  );
});
