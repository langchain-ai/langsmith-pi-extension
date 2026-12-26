import {
  type ContextEvent,
  type ExtensionAPI,
  VERSION as PI_RUNTIME_VERSION,
} from "@earendil-works/pi-coding-agent";
import { Client, RunTree, type RunTreeConfig } from "langsmith";
import {
  createCodingAgentRunTree,
  createMutedCodingAgentChildRun,
} from "@langchain/plugins-base/privacy";
import { getCurrentRunTree } from "langsmith/singletons/traceable";
import { type Config, ConfigSchema, DEFAULT_PROJECT, getConfig } from "./config.js";
import { LS_INTEGRATION, codingAgentMetadata } from "./metadata.js";
import { isRecord } from "./types.js";

export type { Config } from "./config.js";

const STATUS_KEY = "langsmith";

// Pi 0.80.4 added `agent_settled`.
const PI_EMITS_AGENT_SETTLED = (() => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(PI_RUNTIME_VERSION);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 0 || minor > 80 || (minor === 80 && patch >= 4);
})();

interface PendingLlmRun {
  name: string;
  payload: unknown;
  metadata: Record<string, unknown>;
}

interface TraceContext {
  root: RunTree;
  turns: Map<number, RunTree>;

  currentTurn?: RunTree;
  currentLlm?: RunTree;
  pendingLlm?: PendingLlmRun;
  deferNextLlmToNextTurn: boolean;

  tools: Map<string, RunTree>;
  loopResult?: { outputs: Record<string, unknown>; error?: string };
}

type AgentMessage = ContextEvent["messages"][number];

type ExtractMessage<Role extends string> = AgentMessage extends infer T
  ? T extends { role: Role }
    ? T
    : never
  : never;

const isMessage = <Role extends string>(
  message: AgentMessage,
  role: Role,
): message is ExtractMessage<Role> => {
  return message.role === role;
};

const safeAdd = (...value: Array<number | null | undefined>): number | undefined => {
  let result: number | undefined = undefined;
  for (const v of value) {
    if (v == null) continue;
    result ??= 0;
    result += v;
  }
  return result;
};

export const extractUsageMetadata = (
  message: AgentMessage,
): Record<string, unknown> | undefined => {
  if (!isMessage(message, "assistant")) return undefined;

  const usage = message.usage;
  const totalTokens = usage?.totalTokens;
  const totalCost = usage?.cost?.total;
  // Tokens but zero cost means pi has no pricing; omit cost so LangSmith prices it.
  const costUnknown = (totalTokens ?? 0) > 0 && (totalCost ?? 0) === 0;

  const metadata: Record<string, unknown> = {
    input_tokens: safeAdd(usage?.input, usage?.cacheRead, usage?.cacheWrite),
    output_tokens: usage?.output,
    total_tokens: totalTokens,

    input_token_details: {
      cache_read: usage?.cacheRead,
      cache_creation: usage?.cacheWrite,
    },
  };

  if (!costUnknown) {
    metadata.input_cost = safeAdd(
      usage?.cost?.input,
      usage?.cost?.cacheRead,
      usage?.cost?.cacheWrite,
    );
    metadata.output_cost = usage?.cost?.output;
    metadata.total_cost = totalCost;
    metadata.input_cost_details = {
      cache_read: usage?.cost?.cacheRead,
      cache_creation: usage?.cost?.cacheWrite,
    };
  }

  return metadata;
};

const omitKeys = <T extends Record<string, unknown>, K extends keyof T>(
  obj: T,
  ...keys: K[]
): Omit<T, K> => {
  const result = { ...obj };
  for (const key of keys) {
    delete result[key];
  }
  return result;
};

const MULTIMODAL_PART_TYPES = new Set(["image"]);

// Pi represents binary content (e.g. images read by the `read` tool, or attached
// by the user) as { type, mimeType, data }. The LangSmith UI does not recognize
// that shape and renders the raw base64 as text. Convert it to the LangChain v1
// multimodal content block ({ type, mime_type, base64 }) which the UI renders
// inline. Anything that is not a recognized multimodal part passes through
// untouched. Provider request payloads are left alone — they already arrive in
// provider-native format (Anthropic source.base64 / OpenAI image_url) that the
// UI handles.
export const normalizeContentPart = (part: unknown): unknown => {
  if (!isRecord(part)) return part;
  if (typeof part.type !== "string" || !MULTIMODAL_PART_TYPES.has(part.type)) return part;
  if (typeof part.mimeType !== "string" || typeof part.data !== "string") return part;

  const { mimeType, data, ...rest } = part;
  return { ...rest, mime_type: mimeType, base64: data };
};

const normalizeContent = (content: unknown): unknown => {
  if (!Array.isArray(content)) return content;
  return content.map(convertContentPart);
};

// Single per-part converter applied to every message role.
// assistant tool calls become LangSmith `tool_call` parts
// multimodal parts are normalized for inline rendering
// everything else passes through.
const convertContentPart = (part: unknown): unknown => {
  if (isRecord(part) && part.type === "toolCall") {
    const { arguments: args, type: _, ...rest } = part;
    return { type: "tool_call", args, ...rest };
  }

  return normalizeContentPart(part);
};

export const convertMessages = (messages: AgentMessage[]): Record<string, unknown>[] => {
  return messages.map((message) => {
    let { role, content, ...rest } = message as unknown as Record<string, unknown>;

    if (message.role === "toolResult") {
      role = "tool";
    }

    content = normalizeContent(content);

    return { role, content, ...rest };
  });
};

export const convertToolOutputs = (outputs: { result: unknown }) => {
  if (isRecord(outputs.result) && outputs.result.content != null) {
    return {
      output: {
        role: "tool",
        ...outputs.result,
        content: normalizeContent(outputs.result.content),
      },
    };
  }

  return { output: outputs.result };
};

// These LLM runs are created with RunTree rather than a provider wrapper, so
// LangSmith needs an explicit hint to select the trajectory message extractor.
const messageFormatForPayload = (
  payload: unknown,
): "responses" | "anthropic" | "langchain" | "completions" | undefined => {
  if (!isRecord(payload)) return undefined;
  if (Array.isArray(payload.input) && payload.messages == null) return "responses";
  if (Array.isArray(payload.contents) && payload.messages == null) return "langchain";
  if (Array.isArray(payload.messages)) {
    const isAnthropic =
      payload.system != null ||
      payload.max_tokens != null ||
      payload.messages.some(
        (message) =>
          isRecord(message) &&
          Array.isArray(message.content) &&
          message.content.some(
            (part) => isRecord(part) && (part.type === "tool_use" || part.type === "tool_result"),
          ),
      );
    return isAnthropic ? "anthropic" : "completions";
  }
  return undefined;
};

const convertProviderPayload = (payload: unknown) => {
  if (!isRecord(payload)) return { payload };

  if (Array.isArray(payload.input) && payload.messages == null) {
    const { input, ...rest } = payload;
    return {
      messages: input.flatMap<Record<string, unknown>>((maybe) => {
        if (!isRecord(maybe)) return maybe;

        if (maybe.role === "user" && Array.isArray(maybe.content)) {
          const { role, content, ...rest } = maybe;
          return {
            role,
            content: maybe.content.map((maybePart) => {
              if (!isRecord(maybePart)) return maybePart;

              if (maybePart.type === "input_text") {
                const { type: _, ...restPart } = maybePart;
                return { type: "text", ...restPart };
              }

              return maybePart;
            }),
            ...rest,
          };
        }

        return maybe;
      }),
      ...rest,
    };
  }

  // Gemini
  if (Array.isArray(payload.contents) && payload.messages == null) {
    return {
      messages: payload.contents.map((maybe) => {
        if (!isRecord(maybe) || typeof maybe.role !== "string" || !Array.isArray(maybe.parts)) {
          return maybe;
        }

        return {
          role: { user: "user", model: "assistant" }[maybe.role] ?? maybe.role,
          content: maybe.parts.map((part) => {
            if (!isRecord(part)) return part;

            if (typeof part.text === "string") {
              return { type: "text", text: part.text, ...omitKeys(part, "text") };
            }

            if (isRecord(part.functionCall)) {
              return {
                type: "function_call",
                function_call: {
                  id: part.functionCall.id ?? null,
                  name: part.functionCall.name,
                  arguments: part.functionCall.args,
                },
                ...omitKeys(part, "functionCall"),
              };
            }

            if (isRecord(part.functionResponse)) {
              return {
                type: "function_response",
                function_response: part.functionResponse,
                ...omitKeys(part, "functionResponse"),
              };
            }

            if (isRecord(part.imageUrl)) {
              return { type: "image_url", image_url: part.imageUrl, ...omitKeys(part, "imageUrl") };
            }

            return part;
          }),
          ...omitKeys(maybe, "role", "parts"),
        };
      }),
      ...omitKeys(payload, "contents"),
    };
  }

  if (Array.isArray(payload.messages)) {
    const { messages: _, system: __, ...rest } = payload;

    let messages = payload.messages.flatMap((maybe) => {
      if (!isRecord(maybe)) return maybe;

      if (Array.isArray(maybe.content)) {
        // Anthropic: Mislabeled tool messages as user messages
        if (
          maybe.role === "user" &&
          maybe.content.every((part) => isRecord(part) && part.type === "tool_result")
        ) {
          const { role: _, ...rest } = maybe;
          return maybe.content
            .map((part: unknown) => {
              if (!isRecord(part)) return null;
              const { type: __, ...restPart } = part;
              return { role: "tool", ...rest, ...restPart };
            })
            .filter(isRecord);
        }
      }

      return maybe;
    });

    // Anthropic: Handle complex system message
    if (
      payload.system != null &&
      !messages.some((msg) => msg.role === "system" || msg.role === "developer")
    ) {
      const plainSystem =
        Array.isArray(payload.system) &&
        payload.system.length === 1 &&
        payload.system.every((i) => isRecord(i) && i.type === "text" && typeof i.text === "string")
          ? payload.system.at(0).text
          : undefined;

      messages.unshift({
        role: "system",
        content: plainSystem ?? payload.system,
        _raw: payload.system,
      });
    }

    return { messages, ...rest };
  }

  return payload;
};

async function startLlmRun(
  trace: TraceContext,
  parent: RunTree,
  pending: PendingLlmRun,
): Promise<RunTree> {
  const messageFormat = messageFormatForPayload(pending.payload);
  const llm = parent.createChild({
    name: pending.name,
    run_type: "llm",
    inputs: convertProviderPayload(pending.payload),
    metadata: {
      ...pending.metadata,
      ...(messageFormat ? { ls_message_format: messageFormat } : {}),
    },
  });

  trace.currentLlm = llm;
  await safePost(llm);
  return llm;
}

async function safePost(run: RunTree): Promise<void> {
  await run.postRun();
}

async function safeEnd(
  run: RunTree | undefined,
  params: {
    outputs?: Record<string, unknown>;
    error?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  if (!run || run.end_time != null) return;
  await run.end(params.outputs, params.error, undefined, params.metadata);
  await run.patchRun();
}

async function endOpenChildren(trace: TraceContext, reason: string): Promise<void> {
  for (const tool of trace.tools.values()) {
    await safeEnd(tool, { error: `${reason} before tool_execution_end` });
  }
  trace.tools.clear();

  if (trace.pendingLlm) {
    const pending = trace.pendingLlm;
    trace.pendingLlm = undefined;
    await startLlmRun(trace, trace.currentTurn ?? trace.root, pending);
  }
  await safeEnd(trace.currentLlm, { error: `${reason} before LLM message finalized` });
  trace.currentLlm = undefined;

  for (const turn of trace.turns.values()) {
    await safeEnd(turn, { outputs: { incomplete: true }, error: `${reason} before turn_end` });
  }
  trace.currentTurn = undefined;
  trace.turns.clear();
}

function rootRunConfig(
  client: Client,
  extensionConfig: Config,
  prompt: string,
  imageCount: number,
  cwd: string,
  threadId: string | undefined,
  turnNumber: number,
): RunTreeConfig {
  return {
    name: "Pi agent run",
    run_type: "chain",
    project_name: extensionConfig.project,
    client,
    inputs: { prompt, imageCount },
    metadata: {
      // Shared coding-agent-v1 base contract; propagates to all child runs.
      ...codingAgentMetadata({ agentType: "root", threadId, cwd, turnNumber }),
      ...extensionConfig.metadata,
    },
    tags: ["pi", "coding-agent"],
    replicas: extensionConfig.replicas?.map((replica) => ({
      ...(replica.api_url ? { apiUrl: replica.api_url } : {}),
      ...(replica.api_key ? { apiKey: replica.api_key } : {}),
      ...(replica.project ? { projectName: replica.project } : {}),
      ...(replica.updates ? { updates: replica.updates } : {}),
    })),
  };
}

function createRootRun(config: RunTreeConfig, parent: RunTree | undefined): RunTree {
  return parent?.createChild(config) ?? new RunTree(config);
}

function createMutedRootRun(config: RunTreeConfig, parent: RunTree | undefined): RunTree {
  return parent
    ? createMutedCodingAgentChildRun(parent, config, LS_INTEGRATION)
    : createCodingAgentRunTree(config, LS_INTEGRATION, "metadata");
}

export interface LangSmithExtensionOptions {
  /** LangSmith client to use instead of one built from the resolved config. */
  client?: Client;
  /**
   * Extension config to use instead of discovering one from the environment
   * and `.pi/langsmith.json` files. Lets a host application that loads the
   * extension programmatically configure it without touching the process
   * environment.
   */
  config?: Config;
  /**
   * When set, each Pi agent run is created as a child of the returned run
   * instead of starting a new trace. Lets a host application nest Pi runs
   * under a trace it already manages. Called at the start of each agent run;
   * returning `undefined` falls back to a new root trace.
   *
   * The returned run's client and project are inherited by the Pi run, so
   * `config.project`, `config.api_key`, `config.api_url` and `client` no longer
   * affect where these traces land. `config.replicas` still applies.
   */
  getCurrentRunTree?: () => RunTree | undefined;
}

export default async function (pi: ExtensionAPI, options?: LangSmithExtensionOptions) {
  const config =
    options?.config != null
      ? ConfigSchema.parse({
          ...options.config,
          project: options.config.project || DEFAULT_PROJECT,
        })
      : await getConfig();
  const enabled = config.enabled;
  let muted = config.defaultMuted ?? false;

  const client = enabled
    ? (options?.client ?? new Client({ apiKey: config.api_key, apiUrl: config.api_url }))
    : undefined;

  let active: TraceContext | undefined;
  // `agent_settled` events still owed for runs already ended by the next
  // `before_agent_start` (see the `agent_settled` handler).
  let staleSettles = 0;

  // pi exposes no user-turn counter; keep a 1-based one keyed by session id.
  const userTurnByThread = new Map<string, number>();
  const nextUserTurn = (threadId: string | undefined): number => {
    const key = threadId ?? "";
    const next = (userTurnByThread.get(key) ?? 0) + 1;
    userTurnByThread.set(key, next);
    return next;
  };

  const tracingStatus = (status: string) => (muted ? `${status} (muted)` : status);
  const statusText = () => (enabled ? tracingStatus("LangSmith: tracing") : "LangSmith: disabled");

  const statusMessage = () => {
    if (!enabled) {
      return "LangSmith tracing is disabled. Set TRACE_TO_LANGSMITH=true and configure LANGSMITH_PI_API_KEY (or LANGSMITH_PI_ENDPOINT for self-hosted) to enable it.";
    }
    const state = muted ? "enabled and muted" : "enabled";
    const trace = active ? ` (active trace ${active.root.id})` : "";
    return `LangSmith tracing is ${state}${trace}. Use /langsmith-tracing mute or unmute to change it.`;
  };

  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.setStatus(STATUS_KEY, statusText());
  });

  pi.registerCommand("langsmith-tracing", {
    description: "Show LangSmith tracing status, or mute/unmute trace content for this session",
    handler: async (args, ctx) => {
      const action = args.trim();
      if (enabled && (action === "mute" || action === "unmute")) {
        muted = action === "mute";
        if (!active) ctx.ui.setStatus(STATUS_KEY, statusText());
        ctx.ui.notify(
          muted
            ? "LangSmith tracing muted: new runs keep timing and usage but no prompt, tool or reply content."
            : "LangSmith tracing unmuted: new runs include full content.",
          "info",
        );
        return;
      }
      ctx.ui.notify(statusMessage(), enabled ? "info" : "warning");
    },
  });

  if (!enabled || !client) return;
  pi.on("before_agent_start", async (event, ctx) => {
    const previous = active;
    active = undefined;
    if (previous?.loopResult) {
      // The previous run's loop already ended, but its `agent_settled` has not
      // reached us: on Pi <0.87.0 an extension's `agent_settled` handler can
      // start this prompt before ours runs. End it with its real result and
      // skip that settle when it arrives, so it doesn't end this run.
      staleSettles++;
      await safeEnd(previous.root, previous.loopResult);
    } else if (previous) {
      await endOpenChildren(previous, "Pi run replaced by a new run");
      await safeEnd(previous.root, {
        outputs: { interruptedByNextRun: true },
        error: "Trace replaced by a new Pi run",
      });
    }

    const threadId = ctx.sessionManager?.getSessionId?.();
    let parent = undefined;
    if (typeof options?.getCurrentRunTree === "function") {
      parent = options.getCurrentRunTree();
    } else {
      parent = getCurrentRunTree(true);
    }

    const content = event.messageType === "custom" ? event.message.content : event.prompt;
    const prompt =
      typeof content === "string"
        ? content
        : content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n");
    const imageCount =
      event.messageType === "custom"
        ? typeof content === "string"
          ? 0
          : content.filter((part) => part.type === "image").length
        : (event.images?.length ?? 0);

    const rootConfig = rootRunConfig(
      client,
      config,
      prompt,
      imageCount,
      ctx.cwd,
      threadId,
      nextUserTurn(threadId),
    );
    active = {
      root: muted ? createMutedRootRun(rootConfig, parent) : createRootRun(rootConfig, parent),
      turns: new Map(),
      deferNextLlmToNextTurn: false,
      tools: new Map(),
    };
    await safePost(active.root);
    ctx.ui.setStatus(STATUS_KEY, tracingStatus("LangSmith: tracing run"));
  });

  pi.on("session_compact", async (event) => {
    if (!active) return;
    const run = active.root.createChild({
      name: `Context Compaction (${event.reason})`,
      run_type: "chain",
      inputs: { reason: event.reason, willRetry: event.willRetry },
      metadata: { ls_agent_type: "compaction" },
    });
    await safePost(run);
    await safeEnd(run, {
      outputs: {
        summary: event.compactionEntry.summary,
        tokensBefore: event.compactionEntry.tokensBefore,
      },
    });
  });

  pi.on("turn_start", async (event, ctx) => {
    if (!active) return;
    const turn = active.root.createChild({
      name: `Pi turn ${event.turnIndex}`,
      run_type: "chain",
      inputs: { turnIndex: event.turnIndex },
      metadata: {
        ls_provider: ctx.model?.provider,
        ls_model_name: ctx.model?.name?.toLocaleLowerCase(),
        timestamp: event.timestamp,
        // Inner agent-loop (ReAct) index, for debugging only — not turn_number.
        pi_loop_index: event.turnIndex,
      },
    });
    active.turns.set(event.turnIndex, turn);
    active.currentTurn = turn;
    active.deferNextLlmToNextTurn = false;
    await safePost(turn);

    if (active.pendingLlm) {
      const pending = active.pendingLlm;
      active.pendingLlm = undefined;
      await startLlmRun(active, turn, pending);
    }
  });

  pi.on("before_provider_request", async (event, ctx) => {
    if (!active) return;
    const pending = {
      name: ctx.model?.provider ?? ctx.model?.name?.toLocaleLowerCase() ?? "provider request",
      payload: event.payload,
      metadata: {
        ls_provider: ctx.model?.provider,
        ls_model_name: ctx.model?.name?.toLocaleLowerCase(),
      },
      providerResponses: [],
    };

    if (active.deferNextLlmToNextTurn) {
      active.pendingLlm = pending;
      return;
    }

    await startLlmRun(active, active.currentTurn ?? active.root, pending);
  });

  pi.on("message_end", async (event) => {
    if (!active || event.message.role !== "assistant" || !active.currentLlm) return;
    const error =
      event.message.stopReason === "error"
        ? (event.message.errorMessage ?? "Assistant message ended with stopReason=error")
        : undefined;

    await safeEnd(active.currentLlm, {
      outputs: { messages: convertMessages([event.message]) },
      error,
      metadata: {
        stop_reason: event.message.stopReason,
        usage_metadata: extractUsageMetadata(event.message),
      },
    });
    active.currentLlm = undefined;
    active.deferNextLlmToNextTurn = true;
  });

  pi.on("tool_execution_start", async (event) => {
    if (!active) return;
    const parent = active.currentTurn ?? active.root;
    const tool = parent.createChild({
      name: event.toolName,
      run_type: "tool",
      inputs: { toolCallId: event.toolCallId, args: event.args },
      metadata: { toolName: event.toolName, toolCallId: event.toolCallId },
    });
    active.tools.set(event.toolCallId, tool);
    await safePost(tool);
  });

  pi.on("tool_execution_update", async (event) => {
    const tool = active?.tools.get(event.toolCallId);
    if (!tool || !active) return;

    tool.addEvent({ name: "tool_update", kwargs: { partialResult: event.partialResult } });
  });

  pi.on("tool_execution_end", async (event) => {
    const tool = active?.tools.get(event.toolCallId);
    if (!tool || !active) return;

    active.tools.delete(event.toolCallId);

    await safeEnd(tool, {
      outputs: convertToolOutputs(event),
      error: event.isError ? "Tool execution failed" : undefined,
    });
  });

  pi.on("turn_end", async (event) => {
    if (!active) return;
    const turn = active.turns.get(event.turnIndex) ?? active.currentTurn;

    await safeEnd(active.currentLlm, {
      outputs: { messages: convertMessages([event.message]) },
      metadata: { usage_metadata: extractUsageMetadata(event.message) },
    });
    active.currentLlm = undefined;

    await safeEnd(turn, {
      outputs: { messages: convertMessages([event.message]), toolResults: event.toolResults },
    });
    if (turn === active.currentTurn) active.currentTurn = undefined;
  });

  pi.on("agent_end", async (event, ctx) => {
    if (!active) return;

    await endOpenChildren(active, "Pi run ended");

    const lastMessage = event.messages.at(-1);
    let error: string | undefined = undefined;
    if (lastMessage?.role === "assistant") {
      if (lastMessage.stopReason === "error") {
        error = lastMessage.errorMessage;
      } else if (lastMessage.stopReason === "aborted") {
        error = "Assistant message was aborted";
      }
    }

    active.loopResult = {
      outputs: { messages: convertMessages(event.messages), context_usage: ctx.getContextUsage() },
      error,
    };
    // Pi may compact and re-enter the loop without `before_agent_start`; the
    // next loop joins this root and `agent_settled` ends it.
    if (PI_EMITS_AGENT_SETTLED) return;

    await safeEnd(active.root, active.loopResult);

    active = undefined;
    ctx.ui.setStatus(STATUS_KEY, tracingStatus("LangSmith: traced"));
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (staleSettles > 0) {
      // Late settle for a run `before_agent_start` already ended.
      staleSettles--;
      return;
    }
    const settled = active;
    if (!settled) return;
    // Clear before awaiting so a run started meanwhile isn't dropped.
    active = undefined;
    await safeEnd(settled.root, settled.loopResult ?? { outputs: { incomplete: true } });
    ctx.ui.setStatus(STATUS_KEY, tracingStatus("LangSmith: traced"));
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    if (active) {
      await endOpenChildren(active, "Pi session shut down");
      await safeEnd(
        active.root,
        active.loopResult ?? {
          outputs: { shutdown: true },
          error: "Pi session shut down before run completed",
        },
      );

      active = undefined;
    }
    staleSettles = 0;
    await client.awaitPendingTraceBatches();
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}
