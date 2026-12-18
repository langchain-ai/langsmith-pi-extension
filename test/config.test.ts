import { expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getConfig } from "../src/config";

const write = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};

const dirs = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-config-"));
  return { home: path.join(root, "home"), cwd: path.join(root, "cwd") };
};

it("reads defaultMuted from .pi files and ignores the shared files for now", async () => {
  const { home, cwd } = dirs();
  write(path.join(home, ".langsmith-plugins.json"), { enabled: true, api_key: "shared" });
  write(path.join(home, ".pi", "langsmith.json"), {
    defaultMuted: true,
    project: "from-pi-user",
    redact: "set by another plugin",
  });
  const config = await getConfig({ home, cwd, env: {} });
  expect(config).toMatchObject({ enabled: false, defaultMuted: true, project: "from-pi-user" });
  expect(config.api_key).toBeUndefined();
});

it("lets project files beat user files and env beat both", async () => {
  const { home, cwd } = dirs();
  write(path.join(home, ".pi", "langsmith.json"), { enabled: true, project: "user" });
  write(path.join(cwd, ".pi", "langsmith.json"), { project: "project" });
  expect((await getConfig({ home, cwd, env: {} })).project).toBe("project");
  const fromEnv = await getConfig({
    home,
    cwd,
    env: {
      LANGSMITH_PI_PROJECT: "env",
      TRACE_TO_LANGSMITH: "false",
      LANGSMITH_PI_DEFAULT_MUTED: "1",
    },
  });
  expect(fromEnv).toMatchObject({ project: "env", enabled: false, defaultMuted: true });
});

it("mutes on a bad defaultMuted and skips a file with a bad field", async () => {
  const { home, cwd } = dirs();
  write(path.join(home, ".pi", "langsmith.json"), { enabled: true, metadata: { a: 1 } });
  write(path.join(cwd, ".pi", "langsmith.json"), { defaultMuted: "true", project: "kept" });
  expect(await getConfig({ home, cwd, env: {} })).toMatchObject({
    enabled: true,
    defaultMuted: true,
    project: "kept",
    metadata: { a: 1 },
  });
  write(path.join(cwd, ".pi", "langsmith.json"), { enabled: false, project: 5 });
  expect(await getConfig({ home, cwd, env: {} })).toMatchObject({
    enabled: true,
    project: "pi-coding-agent",
  });
  const fromEnv = await getConfig({ home, cwd, env: { LANGSMITH_PI_METADATA: '{"b":2}' } });
  expect(fromEnv.metadata).toEqual({ b: 2 });
});
