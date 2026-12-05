/**
 * Headless (print / pipe) mode — Stage 28a–28c.
 *
 * The non-interactive entry point: read a prompt from argv and/or stdin, run a
 * single QueryEngine turn to completion, render the outcome to stdout in the
 * requested format, and exit with a status code derived from how the loop
 * terminated.
 *
 * This is the SDK-style entry: the whole Agentic Loop wrapped as a
 * stdin→stdout function for CI/CD, git hooks, and other-program integration.
 * It is a *second consumer* of the same QueryEngine event stream the REPL
 * (useAgentSession) consumes — no core-layer changes required.
 *
 * Reference: claude-code-source-code/src/cli/print.ts (runHeadless).
 */

import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import { QueryEngine } from "../core/queryEngine.js";
import type { LoopTerminationReason } from "../core/agenticLoop.js";
import {
  loadPermissionSettings,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
} from "../permissions/permissions.js";
import type { ToolContext } from "../tools/Tool.js";
import type { Usage } from "../types/message.js";
import { createSessionId, createExecutionRecorder, createExecutionReplayFence, initSessionStorage, appendTranscriptEntry, appendCompactionSnapshot } from "../session/storage.js";
import { DEFAULT_MODEL } from "../services/api/client.js";
import { readMergedStringSetting } from "../utils/settings.js";
import { BUILTIN_COMMAND_NAMES } from "../commands/builtinCommandNames.js";
import { getEnabledAgents } from "../agents/registry.js";
import { getActiveOutputStyleName } from "../styles/registry.js";
import { installStreamJsonStdoutGuard } from "../utils/streamJsonStdoutGuard.js";
import { isPowerPointTool, mentionsPresentation, presentationToolMenu } from "../context/powerpoint.js";
import { isPresentationExpansion } from "../context/presentationExpansion.js";

/** Output formats supported in headless mode. */
export type OutputFormat = "text" | "json" | "stream-json";

export interface RunHeadlessOptions {
  /** The prompt given as a positional/`-p` argument (may be empty). */
  promptArg?: string;
  /** Permission mode parsed from argv (`--auto` / `--plan` / `--permission-mode`). */
  permissionMode?: PermissionMode;
  /**
   * `--dangerously-skip-permissions` (bypass). When true, any tool call that
   * would otherwise prompt for confirmation (`ask`) is auto-approved, except
   * a Mail send lacking the current user's exact recipients and body. Unlike
   * `--auto`, the permission mode stays `default`, so explicit `deny` rules in
   * settings.json are still enforced — bypass only collapses the interactive
   * `ask` step, not the security boundary.
   */
  bypassPermissions?: boolean;
  /** `--output-format` (defaults to `text`). */
  outputFormat?: OutputFormat;
}

/** Headless bypass cannot replace the current-user grant for email sending. */
export function headlessPermissionDecision(
  request: PermissionRequest,
  autoApprove: boolean,
): PermissionDecision {
  if (request.requiresHumanReview) return "deny";
  if (request.toolName === "Mail" && request.input.operation === "send") return "deny";
  return autoApprove ? "allow_once" : "deny";
}

/** The `result` SDK message — the single object emitted by `--output-format json`. */
interface ResultMessage {
  type: "result";
  subtype: "success" | "error_max_turns" | "error_during_execution";
  is_error: boolean;
  result: string;
  session_id: string;
  num_turns: number;
  duration_ms: number;
  timings?: import("../core/turnTimings.js").TurnTimings;
  total_cost_usd: number;
  usage: Usage;
}

const EMPTY_USAGE: Usage = { input_tokens: 0, output_tokens: 0 };

/** Write one NDJSON line to stdout. */
function writeJsonLine(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

/**
 * Build the `system/init` message — the first line of a stream-json session,
 * carrying the metadata a remote consumer uses to render pickers / gate UI.
 * Mirrors source's `buildSystemInitMessage` (trimmed to fields CCAGENT has).
 */
function buildInitMessage(params: {
  cwd: string;
  sessionId: string;
  model: string;
  permissionMode: PermissionMode;
  input: string;
  tools: ReturnType<QueryEngine["getModelTools"]>;
}): Record<string, unknown> {
  const menu = presentationToolMenu(params.tools, mentionsPresentation(params.input) || params.tools.some(tool => isPowerPointTool(tool.name)),
    isPresentationExpansion(params.input) ? "InspectPowerPoint" : undefined, params.permissionMode === "plan");
  return {
    type: "system",
    subtype: "init",
    cwd: params.cwd,
    session_id: params.sessionId,
    model: params.model,
    permissionMode: params.permissionMode,
    tools: menu.tools?.map(tool => tool.name) ?? [],
    slash_commands: [...BUILTIN_COMMAND_NAMES].sort(),
    agents: getEnabledAgents().map((a) => a.agentType),
    output_style: getActiveOutputStyleName(),
  };
}

/**
 * Read all of stdin as a UTF-8 string. Returns "" immediately when stdin is a
 * TTY (interactive terminal, no piped data) so `-p "prompt"` without a pipe
 * doesn't hang waiting for EOF.
 */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  return new Promise<string>((resolve, reject) => {
    process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    process.stdin.on("error", reject);
  });
}

/**
 * Merge the piped stdin and the prompt argument into a single input. When both
 * are present the stdin content is treated as context and placed before the
 * instruction, mirroring `cat file.ts | agent -p "explain this code"`.
 */
function mergeInput(stdin: string, promptArg: string): string {
  const s = stdin.trim();
  const p = promptArg.trim();
  if (s && p) return `${s}\n\n${p}`;
  return s || p;
}

/** Extract the concatenated text from an assistant message's content. */
function extractAssistantText(message: MessageParam): string {
  const { content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } =>
      typeof block === "object" && block !== null && (block as { type?: string }).type === "text",
    )
    .map((block) => block.text)
    .join("");
}

/** Map how the loop ended to a `result.subtype`. */
function subtypeForReason(
  reason: LoopTerminationReason | undefined,
): ResultMessage["subtype"] {
  if (reason === "completed") return "success";
  if (reason === "max_turns") return "error_max_turns";
  // aborted / model_error / blocking_limit / undefined → generic execution error
  return "error_during_execution";
}

/** Map how the loop ended to a process exit code (0 = clean success). */
function exitCodeForReason(reason: LoopTerminationReason | undefined): number {
  return reason === "completed" ? 0 : 1;
}

/**
 * Run one headless turn and set the exit status. Let stdout and outstanding
 * filesystem/handle cleanup finish naturally (important for Windows libuv).
 */
export async function runHeadless(options: RunHeadlessOptions): Promise<void> {
  const stdin = await readStdin();
  const input = mergeInput(stdin, options.promptArg ?? "");

  if (!input) {
    process.stderr.write(
      "Error: no input. Provide a prompt via `-p \"...\"` or pipe text on stdin.\n",
    );
    process.exitCode = 1;
    return;
  }

  const cwd = process.cwd();
  const sessionId = createSessionId();

  const permissionSettings = await loadPermissionSettings(cwd);
  const resolvedModel =
    (await readMergedStringSetting(cwd, "model").catch(() => undefined)) ??
    (await readMergedStringSetting(cwd, "defaultModel").catch(() => undefined)) ??
    DEFAULT_MODEL;
  const effectiveMode = options.permissionMode ?? permissionSettings.mode;

  const toolContext: ToolContext = {
    cwd,
    sessionId,
    recordExecutionEvent: createExecutionRecorder(cwd, sessionId),
    findUnresolvedExecutions: createExecutionReplayFence(cwd, sessionId),
    applicationProtection: true,
    // No interactive frontend in headless mode: AskUserQuestion resolves null
    // so the awaiting tool call unblocks instead of hanging.
    requestUserQuestion: async () => null,
  };

  // Mode-aware non-interactive permission policy. The loop only invokes this
  // callback for the `ask` outcome — settings `allow`/`deny` rules, the sandbox
  // auto-allow gate, AND the auto-mode AI classifier are resolved earlier by
  // `checkPermission`, so those security boundaries always hold regardless of
  // what we return here.
  //
  //   - default / plan                   → `deny` (never block waiting for a TTY)
  //   - auto                             → `deny` (Stage 29 alignment: in auto
  //       mode the classifier already returns allow/deny directly; a residual
  //       `ask` only comes from a degrade path — classifier blocked-too-often /
  //       unavailable / EnterPlanMode — which must NOT be auto-approved here)
  //   - --dangerously-skip-permissions   → `allow_once` (explicit bypass only)
  //
  // i.e. only the explicit bypass flag auto-approves; `--auto` no longer means
  // "allow everything" (it means "let the classifier decide").
  const autoApprove = options.bypassPermissions === true;
  const onPermissionRequest = async (request: PermissionRequest): Promise<PermissionDecision> =>
    headlessPermissionDecision(request, autoApprove);

  const engine = new QueryEngine({
    model: resolvedModel,
    toolContext,
    permissionMode: effectiveMode,
    permissionSettings,
    onPermissionRequest,
  });
  const timestamp = new Date().toISOString();
  await initSessionStorage({ sessionId, cwd, startedAt: timestamp, updatedAt: timestamp, model: resolvedModel });
  const messageId = engine.beginUserTurn();
  await appendTranscriptEntry(cwd, sessionId, { type: "message", timestamp, role: "user", message: { role: "user", content: input }, messageId });

  const format = options.outputFormat ?? "text";
  const startedAt = Date.now();
  const streaming = format === "stream-json";

  // stream-json: install the stdout guard BEFORE emitting anything, so a stray
  // console.log from any code path can't corrupt the NDJSON stream. Then emit
  // the init line as message #1.
  if (streaming) {
    installStreamJsonStdoutGuard();
    writeJsonLine(buildInitMessage({ cwd, sessionId, model: resolvedModel, permissionMode: effectiveMode, input,
      tools: engine.getModelTools(mentionsPresentation(input) || mentionsPresentation(engine.getState().messages)) }));
  }

  let finalText = "";
  let localCommand = false;
  let commandFailed = false;
  let reason: LoopTerminationReason | undefined;
  let numTurns = 0;
  let totalUsage: Usage = { ...EMPTY_USAGE };

  try {
    const run = engine.submitMessage(input);
    while (true) {
      const { value, done } = await run.next();
      if (done) {
        reason = value.reason ?? (value.handled && localCommand
          ? commandFailed ? "model_error" : "completed"
          : undefined);
        break;
      }
      switch (value.type) {
        case "command":
          localCommand = true;
          commandFailed ||= value.kind === "error";
          finalText = finalText ? `${finalText}\n\n${value.message}` : value.message;
          break;
        case "assistant_message": {
          await appendTranscriptEntry(cwd, sessionId, { type: "message", timestamp: new Date().toISOString(), role: "assistant", message: value.message, messageId, executionScope: value.executionScope });
          const text = extractAssistantText(value.message);
          if (text.trim()) finalText = text;
          if (streaming) writeJsonLine({ type: "assistant", session_id: sessionId, message: value.message });
          break;
        }
        case "tool_result_message":
          await appendTranscriptEntry(cwd, sessionId, { type: "message", timestamp: new Date().toISOString(), role: "user", message: value.message, messageId, executionScope: value.executionScope });
          if (streaming) writeJsonLine({ type: "user", session_id: sessionId, message: value.message });
          break;
        case "turn_complete":
          numTurns = value.turnCount;
          break;
        case "usage_updated":
          await appendTranscriptEntry(cwd, sessionId, { type: "usage", timestamp: new Date().toISOString(), turn: value.turnUsage, total: value.totalUsage });
          totalUsage = value.totalUsage;
          break;
        case "compacted":
          if (value.trigger !== "micro") await appendCompactionSnapshot(cwd, sessionId, value.trigger, engine.getState().messages);
          break;
        case "error":
          // Always to stderr so it never corrupts the stdout result payload.
          process.stderr.write(`Error: ${value.error.message}\n`);
          break;
        default:
          break;
      }
    }
  } catch (error) {
    // A thrown error never produced a clean result. The structured formats
    // (json / stream-json) still emit a valid `result` line so programmatic
    // consumers get something parseable; text mode falls back to stderr.
    const message = error instanceof Error ? error.message : String(error);
    if (format !== "text") {
      const errResult: ResultMessage = {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: message,
        session_id: sessionId,
        num_turns: numTurns,
        duration_ms: Date.now() - startedAt,
        timings: engine.getTurnTimings(),
        total_cost_usd: 0,
        usage: totalUsage,
      };
      writeJsonLine(errResult);
    } else {
      process.stderr.write(`Fatal: ${message}\n`);
    }
    process.exitCode = 1;
    return;
  }

  // Structured formats: emit the final `result` as the last message. For
  // stream-json it terminates the NDJSON stream; for json it's the sole output.
  if (format !== "text") {
    const result: ResultMessage = {
      type: "result",
      subtype: subtypeForReason(reason),
      is_error: reason !== "completed",
      result: finalText,
      session_id: sessionId,
      num_turns: numTurns,
      duration_ms: Date.now() - startedAt,
        timings: engine.getTurnTimings(),
      // We don't price tokens yet; surface 0 to keep the field stable for
      // consumers (a later stage can wire real cost accounting).
      total_cost_usd: 0,
      usage: totalUsage,
    };
    writeJsonLine(result);
    process.exitCode = exitCodeForReason(reason);
    return;
  }

  // text (default): only the final assistant text, with a trailing newline.
  const out = finalText.endsWith("\n") ? finalText : `${finalText}\n`;
  process.stdout.write(out);
  process.exitCode = exitCodeForReason(reason);
}
