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

it("reads defaultMuted from .pi files and ignores the shared plugin files", async () => {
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

it("lets project files beat user files", async () => {
  const { home, cwd } = dirs();
  const replicas = [{ api_url: "https://replica", api_key: "replica-key", project: "copy" }];
  write(path.join(home, ".pi", "langsmith.json"), {
    enabled: true,
    project: "user",
    api_key: "user-key",
    api_url: "https://user",
    metadata: { from: "user" },
    replicas,
  });
  write(path.join(cwd, ".pi", "langsmith.json"), {
    project: "project",
    metadata: { from: "project" },
  });
  expect(await getConfig({ home, cwd, env: {} })).toMatchObject({
    project: "project",
    api_key: "user-key",
    api_url: "https://user",
    metadata: { from: "project" },
    replicas,
  });
});

it("lets env vars beat files", async () => {
  const { home, cwd } = dirs();
  write(path.join(home, ".pi", "langsmith.json"), { enabled: true, project: "user" });
  const env = {
    LANGSMITH_PI_PROJECT: "env",
    TRACE_TO_LANGSMITH: "false",
    LANGSMITH_PI_DEFAULT_MUTED: "1",
  };
  expect(await getConfig({ home, cwd, env })).toMatchObject({
    project: "env",
    enabled: false,
    defaultMuted: true,
  });
});

it("falls back to LANGSMITH_DEFAULT_MUTED", async () => {
  const { home, cwd } = dirs();
  const config = await getConfig({ home, cwd, env: { LANGSMITH_DEFAULT_MUTED: "1" } });
  expect(config.defaultMuted).toBe(true);
});

it("replaces file metadata with env metadata instead of merging", async () => {
  const { home, cwd } = dirs();
  write(path.join(home, ".pi", "langsmith.json"), { metadata: { a: 1 } });
  const config = await getConfig({ home, cwd, env: { LANGSMITH_PI_METADATA: '{"b":2}' } });
  expect(config.metadata).toEqual({ b: 2 });
});

it("mutes on a bad defaultMuted and keeps the other fields", async () => {
  const { home, cwd } = dirs();
  write(path.join(home, ".pi", "langsmith.json"), { enabled: true, metadata: { a: 1 } });
  write(path.join(cwd, ".pi", "langsmith.json"), { defaultMuted: "true", project: "kept" });
  expect(await getConfig({ home, cwd, env: {} })).toMatchObject({
    enabled: true,
    defaultMuted: true,
    project: "kept",
    metadata: { a: 1 },
  });
});

it("turns tracing off and mutes for an invalid or broken file", async () => {
  const { home, cwd } = dirs();
  const file = path.join(cwd, ".pi", "langsmith.json");
  const restricted = { enabled: false, defaultMuted: true, project: "pi-coding-agent" };
  write(file, { enabled: true, project: 5 });
  expect(await getConfig({ home, cwd, env: {} })).toMatchObject(restricted);
  fs.writeFileSync(file, '{"enabled": true,');
  expect(await getConfig({ home, cwd, env: {} })).toMatchObject(restricted);
});

it("keeps tracing on but muted for a broken file when TRACE_TO_LANGSMITH is set", async () => {
  const { home, cwd } = dirs();
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "langsmith.json"), '{"enabled": true,');
  const env = { TRACE_TO_LANGSMITH: "true" };
  expect(await getConfig({ home, cwd, env })).toMatchObject({ enabled: true, defaultMuted: true });
});
