import { expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../src/index";
import { replayExtension } from "./utils/replay";
import { mockClient } from "./utils/mock_client";
import { decodeBody, toolCallsRecording } from "./utils/recording";

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

const wire = async (
  client: ReturnType<typeof mockClient>["client"],
  callSpy: ReturnType<typeof mockClient>["callSpy"],
) => {
  await client.awaitPendingTraceBatches();
  return (callSpy.mock.calls as unknown[][])
    .map((call) => decodeBody((call.at(-1) as { body: unknown }).body))
    .join("\n");
};

it("sends no prompt, tool or reply content when muted by config", async () => {
  const { client, callSpy } = mockClient();
  await replayExtension(
    (pi) => extension(pi, { client, config: { enabled: true, defaultMuted: true } }),
    await toolCallsRecording(),
  );
  const sent = await wire(client, callSpy);
  expect(sent).toContain("content omitted because tracing is muted");
  expect(sent).toContain('"ls_tracing_mode":"metadata"');
  expect(sent).toContain("usage_metadata");
  expect(sent).not.toContain("src/config.ts");
});

const runWithCommands = async (
  commands: string[],
  { enabled = true, midRun = false }: { enabled?: boolean; midRun?: boolean } = {},
) => {
  const { client, callSpy } = mockClient();
  const ui = { notify: vi.fn(), setStatus: vi.fn() };
  let handler: CommandHandler | undefined;
  let sent = false;
  const sendCommands = async () => {
    if (sent) return;
    sent = true;
    for (const command of commands) await handler!(command, { ui });
  };
  await replayExtension(
    async (pi) => {
      pi.registerCommand = ((_: string, options: { handler: CommandHandler }) => {
        handler = options.handler;
      }) as ExtensionAPI["registerCommand"];
      await extension(pi, { client, config: { enabled } });
      if (midRun) pi.on("turn_start", sendCommands);
      else await sendCommands();
    },
    await toolCallsRecording(),
  );
  return { sent: await wire(client, callSpy), ...ui };
};

it("mutes new runs from the /langsmith-tracing command", async () => {
  const { sent, notify, setStatus } = await runWithCommands(["mute ", ""]);
  expect(notify).toHaveBeenCalledWith(expect.stringMatching(/^LangSmith tracing muted/), "info");
  expect(notify).toHaveBeenCalledWith(
    expect.stringMatching(/^LangSmith tracing is enabled and muted\./),
    "info",
  );
  expect(setStatus).toHaveBeenCalledWith(expect.anything(), "LangSmith: tracing (muted)");
  expect(sent).not.toContain("src/config.ts");
});

it("leaves a run in progress unmuted and its status unchanged", async () => {
  const { sent, notify, setStatus } = await runWithCommands(["mute"], { midRun: true });
  expect(notify).toHaveBeenCalledWith(expect.stringMatching(/^LangSmith tracing muted/), "info");
  expect(setStatus).not.toHaveBeenCalled();
  expect(sent).toContain("src/config.ts");
});

it("sends full content again after unmute", async () => {
  const { sent } = await runWithCommands(["mute", "unmute"]);
  expect(sent).toContain("src/config.ts");
});

it("only warns when mute is used with tracing disabled", async () => {
  const { notify } = await runWithCommands(["mute"], { enabled: false });
  expect(notify).toHaveBeenCalledWith(
    expect.stringMatching(/^LangSmith tracing is disabled/),
    "warning",
  );
});
