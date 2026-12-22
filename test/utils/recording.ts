import * as fs from "node:fs";

export const toolCallsRecording = () =>
  fs.promises.readFile(
    new URL("../recordings/anthropic-tool-calls.jsonl", import.meta.url),
    "utf-8",
  );

export const decodeBody = (body: unknown) =>
  typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array);
