import * as os from "node:os";
import * as path from "node:path";

import {
  type CommonConfig,
  type CommonConfigResult,
  mergeCommonConfig,
  parseCommonConfig,
  readCommonConfigFile,
} from "@langchain/plugins-base/settings";

import { z } from "zod";

const ReplicaSchema = z.preprocess(
  (value) => {
    if (value == null || typeof value !== "object" || Array.isArray(value)) {
      return value;
    }

    const replica = value as Record<string, unknown>;
    return {
      api_url: replica.api_url ?? replica.apiUrl,
      api_key: replica.api_key ?? replica.apiKey,
      project: replica.project ?? replica.projectName,
      updates: replica.updates,
    };
  },
  z.object({
    api_url: z.string().optional(),
    api_key: z.string().optional(),
    project: z.string().optional(),
    updates: z.record(z.string(), z.unknown()).optional(),
  }),
);

export const DEFAULT_PROJECT = "pi-coding-agent";

const NO_MANAGED_CONFIG: CommonConfigResult = { status: "absent", common: {}, diagnostics: [] };

const PI_CONFIG_FIELDS = [
  "enabled",
  "defaultMuted",
  "api_key",
  "api_url",
  "project",
  "metadata",
  "replicas",
] as const;

export const ConfigSchema = z.object({
  // TRACE_TO_LANGSMITH == true
  enabled: z.boolean(),

  // LANGSMITH_PI_DEFAULT_MUTED
  defaultMuted: z.boolean().optional(),

  // LANGSMITH_PI_API_KEY or LANGSMITH_API_KEY
  api_key: z.string().optional(),

  // LANGSMITH_PI_ENDPOINT or LANGSMITH_ENDPOINT
  api_url: z.string().optional(),

  // LANGSMITH_PI_PROJECT or LANGSMITH_PROJECT
  project: z.string().optional(),

  // LANGSMITH_PI_METADATA
  metadata: z.record(z.string(), z.unknown()).optional(),

  // LANGSMITH_PI_RUNS_ENDPOINTS
  replicas: z.array(ReplicaSchema).optional(),
});

const PartialConfigSchema = ConfigSchema.partial();

export type Config = z.infer<typeof ConfigSchema>;

function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return undefined;
}

function parseJson(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return undefined;
  if (value.trim().length === 0) return undefined;
  try {
    return JSON.parse(value);
  } catch (error) {
    return undefined;
  }
}

const stripUndefined = <T extends Record<string, unknown>>(value: T): Partial<T> => {
  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<T>;
};

function readPiConfigFile(file: string): CommonConfig {
  const { raw } = readCommonConfigFile(file);
  if (raw === undefined) return {};
  const piFields = Object.fromEntries(
    PI_CONFIG_FIELDS.filter((field) => Object.hasOwn(raw, field)).map((field) => [
      field,
      raw[field],
    ]),
  );
  const parsed = parseCommonConfig(piFields);
  return parsed.status === "valid" ? parsed.common : {};
}

function getVar(suffix: string, env: Record<string, string | undefined>): string | undefined {
  return env[`LANGSMITH_PI_${suffix}`] ?? env[`LANGSMITH_${suffix}`];
}

const readConfigEnv = (env: Record<string, string | undefined>): Partial<Config> => {
  const enabled = parseBoolean(env.TRACE_TO_LANGSMITH);
  const defaultMuted = parseBoolean(getVar("DEFAULT_MUTED", env));

  return stripUndefined(
    PartialConfigSchema.parse({
      enabled,
      defaultMuted,
      api_key: getVar("API_KEY", env),
      api_url: getVar("ENDPOINT", env),
      project: getVar("PROJECT", env),
      metadata: parseJson(getVar("METADATA", env)),
      replicas: parseJson(getVar("RUNS_ENDPOINTS", env)),
    }),
  );
};

const getHomeDir = () => process.env.HOME ?? os.homedir();

export async function getConfig(options?: {
  home: string;
  cwd: string;
  env: Record<string, string | undefined>;
}) {
  const home = options?.home ?? getHomeDir();
  const cwd = options?.cwd ?? process.cwd();
  const env = options?.env ?? process.env;

  const projectFile = readPiConfigFile(path.join(cwd, ".pi", "langsmith.json"));
  const userFile = readPiConfigFile(path.join(home, ".pi", "langsmith.json"));
  const envConfig = readConfigEnv(env);
  const merged = mergeCommonConfig(
    { harness: projectFile, user: userFile, managed: NO_MANAGED_CONFIG, env: envConfig },
    { envFirst: true },
  );

  return ConfigSchema.parse(
    stripUndefined({
      enabled: merged.enabled,
      defaultMuted: merged.defaultMuted,
      api_key: merged.api_key,
      api_url: merged.api_url,
      project: merged.project ?? DEFAULT_PROJECT,
      metadata: envConfig.metadata ?? projectFile.metadata ?? userFile.metadata,
      replicas: merged.replicas,
    }),
  );
}
