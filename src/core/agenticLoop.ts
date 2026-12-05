/**
 * Agentic Loop — Core loop orchestration for one user query.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import { executionHash, recordExecution, type ExecutionScope } from "../session/execution.js";
import { PlatformServiceError, type PlatformCallReceipt } from "../platform/gatewayClient.js";
import { APIError } from "@anthropic-ai/sdk";
import { requirePlatformScope } from "../platform/account.js";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages.js";
import {
  checkPermission,
  isPrivatePresentationReview,
  loadPermissionSettings,
  matchesPermissionRule,
  PermissionModeChanged,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
  type PermissionRuleSet,
  type PermissionSettings,
} from "../permissions/permissions.js";
import { pluginApprovalRule, pluginMayRequireApproval } from "../plugins/approvalRules.js";
import { measureStage, currentTurnTimings } from "./turnTimings.js";
import { streamMessage } from "../services/api/streaming.js";
import { assertApplicationProtection } from "../permissions/applicationProtection.js";
import { ESCALATED_MAX_TOKENS, MAX_OUTPUT_TOKENS_RECOVERY_LIMIT } from "../services/api/client.js";
import { DeepSeekStreamError } from "../services/api/providers/deepseekChat.js";
import { canAdaptThinkingAfterLimit } from "../utils/thinking.js";
import type { QuerySource } from "../services/api/withRetry.js";
import { compactMessages } from "../context/compaction.js";
import { findEnabledToolByName, getEnabledToolManifest, type EnabledToolManifest } from "../tools/index.js";
import { truncateToolResult, type Tool, type ToolContext, type ToolResult } from "../tools/Tool.js";
import { resolveToolDecisionPolicy } from "../tools/decisionPolicy.js";
import { appendTextToContent, prependTextToContent } from "../tools/contentBlocks.js";
import {
  preflightComputerActionGroupWithJev,
  preflightComputerActionWithJev,
  validateComputerActionGroupPlan,
} from "../tools/computerUseTools.js";
import {
  grantBrowserSearchExecution,
  preflightBrowserSearchWithJev,
  revokeBrowserSearchExecution,
  validateBrowserSearchInput,
  type BrowserSearchFinalPermission,
} from "../tools/browserSearchTool.js";
import { endComputerUseIndicatorSession } from "../tools/computerUseIndicator.js";
import { preflightRhinoActionWithJev, preflightRhinoInspectWithJev, type RhinoJevPreapproval } from "../tools/rhinoTools.js";
import { getCachedRhinoObservation } from "../tools/rhinoBackend.js";
import { canDispatchRhinoFastStep, decideRhinoSequenceBatchWithJev, RHINO_FAST_ACTIONS, type RhinoJevBatchStep, type RhinoJevDecision, type RhinoJevProposedAction } from "../tools/rhinoJev.js";
import { checkDispatchGuard } from "../permissions/dispatchGuards.js";
import { validateMailInput } from "../tools/mailTool.js";
import { validateRhinoFastInput } from "../tools/rhinoSequence.js";
import {
  decideToolUseWithJev,
  shouldUseJevToolClassifier,
} from "../permissions/jevToolClassifier.js";
import { classifyAutoModeAction } from "../permissions/autoClassifier.js";
import {
  activateConditionalSkillsForPaths,
  extractToolFilePaths,
} from "../services/skills/conditional.js";
import { estimateSystemPromptTokens, estimateToolDefinitionTokens, getContextWindowForModel, tokenCountWithEstimation } from "../utils/tokens.js";
import { resolveProfile } from "../services/api/providers/profile.js";
import { appendRuntimeContext, type RuntimeEnvironmentContext } from "../context/runtimeContext.js";
import { ToolDiscovery, TOOL_SEARCH_NAME } from "../tools/toolDiscovery.js";
import { fileHistoryTrackEdit } from "../session/fileHistory.js";
import { unverifiedPresentationLinks } from "../tools/powerpointDelivery.js";
import { mentionsPresentation, presentationToolMenu, type ExpansionTool } from "../context/powerpoint.js";
import { hasInspectedSource, isPresentationExpansion } from "../context/presentationExpansion.js";
import { setToolStatus } from "../state/toolStatusStore.js";
import * as path from "node:path";
import { calculateTokenWarningState, type TokenWarningResult } from "../context/autoCompact.js";
import type { ContentBlock, TextBlock, ToolUseBlock, Usage } from "../types/message.js";
import {
  runPreToolUseHooks,
  runPostToolUseHooks,
  runStopHooks,
  runSubagentStopHooks,
} from "../hooks/index.js";

/** Turn budget for bounded callers such as unattended schedules. */
export const MAX_TOOL_TURNS = 50;

/**
 * Stage 27: injected when output is truncated and the silent 64K escalation
 * already happened — the model is asked to resume from the cut point. Copied
 * verbatim from source (query.ts) because the wording is load-bearing: it
 * stops the model from apologizing / recapping (which would waste the very
 * tokens we're trying to conserve).
 */
const MAX_OUTPUT_TOKENS_RECOVERY_PROMPT =
  "Output token limit hit. Resume directly — no apology, no recap of what you were doing. " +
  "Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.";
const TRUNCATED_TOOL_RECOVERY_PROMPT =
  "Output token limit hit inside a tool turn. None of the tool calls in that response were executed. " +
  "Continue the original task from the last confirmed tool results. Do not repeat successful operations. " +
  "Issue just one small, complete tool call at a time. For file generation, write a small first section to a new file, " +
  "then use targeted Edit calls anchored on the last confirmed text to extend it. Read existing files before editing. " +
  "Do not resend the full file or the previous batch. Verify the finished result before delivery.";

export type LoopTerminationReason =
  | "completed"
  | "aborted"
  | "model_error"
  | "output_limit"
  | "delivery_review_failed"
  | "max_turns"
  | "blocking_limit";

export interface LoopState {
  messages: MessageParam[];
  turnCount: number;
  aborted: boolean;
}

export interface ToolExecutionResult {
  toolUseId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  result: ToolResult;
}

export type AgenticLoopEvent =
  | { type: "text"; text: string }
  | { type: "thinking_start" }
  | { type: "thinking_delta"; thinking: string }
  | { type: "thinking_done"; thinking: string; signature?: string }
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use_start"; id: string; name: string }
  | { type: "tool_use_ready"; id: string; name: string; input?: unknown }
  | { type: "permission_request"; request: PermissionRequest }
  | {
      type: "tool_use_done";
      id: string;
      name: string;
      input: Record<string, unknown>;
      result: ToolResult;
    }
  | { type: "assistant_message"; message: MessageParam; executionScope?: ExecutionScope }
  | { type: "tool_result_message"; message: MessageParam; executionScope?: ExecutionScope }
  | { type: "messages_updated"; messages: MessageParam[] }
  | { type: "turn_complete"; reason: LoopTerminationReason; turnCount: number }
  | { type: "token_warning"; warning: TokenWarningResult }
  | {
      type: "context_compacted";
      messages: MessageParam[];
      summary?: string;
      trigger: "auto";
    }
  | {
      /**
       * Stage 27: surfaced while the API layer is backing off before
       * re-issuing a request after a transient failure (429 / 5xx / network).
       * Lets the UI show "Retrying in Xs… (attempt N/M)".
       */
      type: "api_retry";
      attempt: number;
      maxRetries: number;
      delayMs: number;
      message: string;
    }
  | {
      /**
       * Stage 27: the loop is about to re-run the current turn from scratch —
       * either after a silent max_tokens escalation to 64K, or after a
       * reactive compaction triggered by a prompt-too-long error. The UI uses
       * this to clear any partially-streamed text so the re-run renders
       * cleanly instead of concatenating onto the truncated output.
       */
      type: "stream_restart";
      reason: "max_tokens_escalation" | "output_limit_continuation" | "reactive_compact" | "presentation_review" | "presentation_expansion_fallback";
    }
  | {
      /**
       * Emitted right after the per-turn streaming API call resolves and
       * the loop has folded the response usage into its running totals.
       * `turnUsage` is just this turn's usage; `cumulativeUsage` is
       * everything spent in this `query()` invocation so far.
       *
       * The parent QueryEngine has its own `usage_updated` event for the
       * top-level loop's bookkeeping; this one exists so sub-agent
       * runners (`runChildAgent`) can publish live token counts to the
       * UI store while the sub-agent is still mid-flight, mirroring
       * Claude Code's per-agent "28.0k tokens" line.
       */
      type: "turn_usage";
      turnUsage: Usage;
      cumulativeUsage: Usage;
      turnCount: number;
    }
  | { type: "error"; error: Error };

export interface AgenticLoopResult {
  /** Text actually delivered by a normally finished response, excluding exhausted truncation recovery. */
  deliveredText?: string;
  state: LoopState;
  usage: Usage;
  lastCallUsage: Usage;
  lastCallUsageAnchorIndex: number;
  lastCallSystemPromptTokens?: number;
  lastCallToolDefinitionTokens?: number;
  reason: LoopTerminationReason;
}

export interface QueryParams {
  messages: MessageParam[];
  /** Account-bound preparation before every model call, including tool continuations. */
  prepareMessages?: (messages: MessageParam[]) => Promise<MessageParam[]>;
  /** Raw text from this foreground human turn; never derived from transcript roles. */
  directUserTurnText?: string;
  systemPrompt?: string;
  /** Latest workspace state, restored if in-loop compaction removed its snapshot. */
  runtimeContext?: RuntimeEnvironmentContext;
  tools?: Anthropic.Tool[];
  /** Dynamic tool list getter — called on each API iteration to reflect mode changes. */
  getTools?: () => Anthropic.Tool[];
  /** Shared across foreground turns; child invocations create their own scope. */
  toolDiscovery?: ToolDiscovery;
  model: string;
  /** Resolved profile window. When omitted the loop resolves it itself. */
  contextWindow?: number;
  /** The last completed request's usage covers history through this assistant. */
  initialCallUsage?: Usage;
  initialUsageAnchorIndex?: number;
  initialSystemPromptTokens?: number;
  initialToolDefinitionTokens?: number;
  /** The parent just failed to summarize this history; avoid an immediate duplicate request. */
  initialCompactionFailed?: boolean;
  abortSignal?: AbortSignal;
  toolContext: ToolContext;
  maxTurns?: number;
  /**
   * Stage 27: foreground (user waiting) vs background (sub-agent / summary).
   * Threaded into the streaming layer so 529 capacity overloads are retried
   * for foreground turns and dropped fast for background ones. Defaults to
   * foreground when unset.
   */
  querySource?: QuerySource;
  permissionMode?: PermissionMode;
  permissionSettings?: PermissionSettings;
  sessionPermissionRules?: PermissionRuleSet;
  onPermissionRequest?: (request: PermissionRequest) => Promise<PermissionDecision>;
  /**
   * Headless flag — mirrors source's
   * `toolPermissionContext.shouldAvoidPermissionPrompts` from
   * claude-code-source-code/src/tools/AgentTool/runAgent.ts:436-451.
   *
   * When true, any tool call that resolves to `behavior: "ask"` is
   * auto-denied WITHOUT invoking `onPermissionRequest`. We keep
   * `onPermissionRequest` plumbed through (parity with source's
   * `canUseTool` forwarding) but the agentic loop short-circuits
   * before it can fire, with a richer denial message that gives the
   * model workaround guidance instead of "user rejected".
   *
   * Set to true for backgrounded sub-agents (no UI to ask), or any
   * future "non-interactive" execution context.
   */
  shouldAvoidPermissionPrompts?: boolean;
  /**
   * Stage 22: when set, the loop fires SubagentStop hooks (with the
   * supplied id + type) instead of Stop hooks at the end of the
   * conversation. Mirrors source's
   *   `const hookEvent = subagentId ? 'SubagentStop' : 'Stop'`
   * in utils/hooks.ts:executeStopHooks. The top-level main agent
   * leaves this undefined; runChildAgent + runAsyncAgent pass their
   * own id + type so SubagentStop hooks fire per-agent.
   */
  subagentInfo?: { agentId: string; agentType: string };
}

export interface RunToolsOptions {
  /** Definitions advertised for this model turn, before any discovery results. */
  advertisedToolNames?: ReadonlySet<string>;
  /** Runtime-only nested Rhino lane. Never comes from model input. */
  rhinoFastLane?: boolean;
  /** Runtime-only, exact-input-bound Jev result from the sequence preflight. */
  rhinoFastPreapproval?: RhinoJevPreapproval;
  permissionMode?: PermissionMode;
  permissionSettings?: PermissionSettings;
  sessionPermissionRules?: PermissionRuleSet;
  onPermissionRequest?: (request: PermissionRequest) => Promise<PermissionDecision>;
  /** See RunQueryParams.shouldAvoidPermissionPrompts. */
  shouldAvoidPermissionPrompts?: boolean;
  /**
   * Conversation so far (before the current tool-use action). Threaded into
   * `checkPermission` so the Auto Mode classifier can infer user intent.
   * Stage 1: passed through but not yet consumed by the permission engine.
   */
  conversationMessages?: MessageParam[];
  /** Runtime-only raw foreground human input for Mail.send authorization. */
  directUserTurnText?: string;
  /** Active model handle, forwarded to the Auto Mode classifier. */
  model?: string;
}

/**
 * Maximum number of concurrency-safe tools to run in parallel within a
 * single batch. Mirrors source's `getMaxToolUseConcurrency()` (default
 * 10) — high enough to amortize a fan-out across many sub-agents,
 * low enough that the OS doesn't choke on subprocess explosions.
 */
const MAX_TOOL_USE_CONCURRENCY = 10;

/**
 * Extract the joined plain-text from an assistant message's content
 * blocks. Used as the `last_assistant_message` payload for Stop /
 * SubagentStop hooks. Returns `undefined` when there's no text at
 * all (e.g. a turn whose entire output is tool_use blocks).
 */
function extractLastAssistantText(content: ContentBlock[]): string | undefined {
  const text = content
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : undefined;
}

/**
 * Build the denial message used when a backgrounded sub-agent (or any
 * other headless context) hits an "ask" rule. The body mirrors source's
 * `DONT_ASK_REJECT_MESSAGE` + `DENIAL_WORKAROUND_GUIDANCE` from
 * claude-code-source-code/src/utils/messages.ts:227-240:
 *
 *   - Tell the model WHY it was denied (no UI), so it doesn't keep
 *     retrying with the same tool.
 *   - Tell it what it CAN do (try alternative tools) — but not in
 *     malicious / bypass-the-intent ways.
 *   - Tell it to STOP and report back when the capability is essential.
 *
 * Compressed to a couple of sentences to keep the tool_result lean —
 * source's message is verbose because it has to cover hooks, classifier
 * fallback, and policy escalation paths we don't have here.
 */
function buildHeadlessDenialMessage(toolName: string): string {
  return (
    `Permission to use ${toolName} has been denied: this sub-agent is ` +
    `running in the background and cannot prompt the user for approval. ` +
    `You may attempt to accomplish this action with other tools that don't ` +
    `require approval, but do NOT try to bypass the denial in ways that ` +
    `defeat its intent. If this capability is essential to complete the ` +
    `task, STOP and report the blocked action in your final summary so the ` +
    `user can either pre-approve the tool or run the task in the foreground.`
  );
}

interface ToolBatch {
  isConcurrencySafe: boolean;
  blocks: ToolUseBlock[];
}

/**
 * Partition the assistant's tool_use blocks into ordered batches.
 *
 * Mirrors source's `partitionToolCalls` in
 * claude-code-source-code/src/services/tools/toolOrchestration.ts:91 —
 * consecutive concurrency-safe blocks coalesce into one parallel
 * batch; everything else becomes its own singleton batch (which the
 * runner will execute serially).
 *
 * Crucially we MUST keep the original block order across batches so
 * the `executions` array we hand back, and therefore the
 * `tool_use_done` events the agentic loop yields, line up with the
 * order the model's tool_use blocks appeared in the assistant message
 * (the API also requires tool_results to follow that order).
 */
/** Runtime scopes are capabilities, not suggestions from a model's tool schema. */
function findContextTool(context: ToolContext, name: string): Tool | undefined {
  if (context.scopedTools === undefined) return findEnabledToolByName(name);
  if (context.abortSignal?.aborted) return undefined;
  const matches = context.scopedTools.filter((tool) => tool.name === name);
  return matches.length === 1 && matches[0]!.isEnabled() ? matches[0] : undefined;
}

function contextToolManifest(context: ToolContext): EnabledToolManifest {
  if (context.scopedTools === undefined) return getEnabledToolManifest();
  return { revision: 1, tools: context.scopedTools.filter((tool) => findContextTool(context, tool.name) === tool).map((tool) => ({
    name: tool.name, description: tool.description, inputSchema: tool.inputSchema, decisionPolicy: resolveToolDecisionPolicy(tool),
  })) };
}

function partitionToolCalls(blocks: ToolUseBlock[], context: ToolContext): ToolBatch[] {
  const batches: ToolBatch[] = [];
  for (const block of blocks) {
    const tool = findContextTool(context, block.name);
    const safe = !pluginMayRequireApproval(block.name) && !!tool?.isConcurrencySafe?.(
      (block.input as Record<string, unknown>) ?? {},
    );
    const last = batches[batches.length - 1];
    if (safe && last?.isConcurrencySafe) {
      last.blocks.push(block);
    } else {
      batches.push({ isConcurrencySafe: safe, blocks: [block] });
    }
  }
  return batches;
}

interface RunOneToolReturn {
  execution: ToolExecutionResult;
  permissionRequest?: PermissionRequest;
  rawResult?: ToolResult;
  persistedResult?: ToolResult;
  rhinoJevDecision?: RhinoJevDecision;
  toolDispatched?: boolean;
}

/**
 * Run one tool_use block end-to-end: name lookup, permission check,
 * the actual `tool.call()`, and result truncation. Pure of any
 * mutation outside its return value — the caller is responsible for
 * stitching the per-block results into the final `executions` /
 * `toolResults` / `permissionRequests` arrays in the correct order.
 *
 * Extracted from the old monolithic `runTools` body so that batches
 * of concurrency-safe blocks can be fanned out via `Promise.all`
 * without duplicating the permission + truncation + activation logic.
 */
async function runOneToolBlock(
  block: ToolUseBlock,
  context: ToolContext,
  options: RunToolsOptions,
): Promise<RunOneToolReturn> {
  const startedAt = Date.now();
  if (context.recordExecutionEvent) await recordExecution(context, { phase: "tool_call", toolUseId: block.id, toolName: block.name, inputHash: executionHash(block.input) });
  const returned = await runOneToolBlockImpl(block, context, options);
  const unchanged = returned.persistedResult?.content === returned.execution.result.content
    && returned.persistedResult?.isError === returned.execution.result.isError
    && returned.persistedResult?.executionOutcome === returned.execution.result.executionOutcome;
  if (!returned.toolDispatched) await recordExecution(context, {
    phase: "tool_approval", toolUseId: block.id, toolName: block.name, decision: "not_dispatched",
  });
  await recordExecution(context, {
    phase: "tool_settled", toolUseId: block.id, toolName: block.name,
    status: returned.toolDispatched ? returned.persistedResult && returned.persistedResult.executionOutcome !== "unknown" ? "settled" : "unknown" : "not_dispatched",
    durationMs: Date.now() - startedAt,
    ...(!unchanged ? { result: returned.execution.result } : {}),
  });
  return returned;
}

async function runOneToolBlockImpl(
  block: ToolUseBlock,
  context: ToolContext,
  options: RunToolsOptions,
  preOutcome?: Awaited<ReturnType<typeof runPreToolUseHooks>>,
): Promise<RunOneToolReturn> {
  await requirePlatformScope();
  let toolDispatched = false;
  let startRecorded = false;
  let persistedResult: ToolResult | undefined;
  let toolInput = (block.input as Record<string, unknown>) ?? {};
  if (options.advertisedToolNames && !options.rhinoFastLane && !options.advertisedToolNames.has(block.name)) {
    return { execution: { toolUseId: block.id, toolName: block.name, toolInput, result: {
      content: `Tool "${block.name}" was not loaded for this model turn. Use an advertised tool, or ToolSearch if this scope provides it, before calling a deferred tool.`,
      isError: true,
    } } };
  }
  const tool = findContextTool(context, block.name);
  if (!tool || (context.agentTeamsAllowed === false && (["TeamCreate", "TeamDelete", "SendMessage", "AgentTeamMode"].includes(block.name) || (block.name === "Agent" && Boolean(toolInput.team_name || toolInput.name))))) {
    const result: ToolResult = {
      content: `Error: Tool "${block.name}" is unknown or was disabled after the model selected it. Refresh the enabled tools list before retrying.`,
      isError: true,
    };
    return {
      execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
    };
  }

  try {
    if (options.rhinoFastLane) {
      validateRhinoFastInput(block.name, toolInput, context.cwd);
      if (context.abortSignal?.aborted) throw new Error("Rhino fast lane aborted before dispatch");
      const settings = options.permissionSettings ?? await loadPermissionSettings(context.cwd);
      if ([...settings.deny, ...(options.sessionPermissionRules?.deny ?? [])].some(rule => matchesPermissionRule(rule, block.name, toolInput))) {
        throw new Error(`Rhino fast lane stopped by an explicit ${block.name} deny rule`);
      }
    }
    // Hard application boundary precedes hooks, Full Mode and skill allow rules.
    await assertApplicationProtection(block.name, toolInput, context);
    // ─── Stage 22: PreToolUse hooks ────────────────────────────────
    // Fire user-defined PreToolUse hooks BEFORE the permission check.
    // A hook can:
    //   - veto the tool call (blockingError → result becomes an error)
    //   - override the permission decision (allow / ask / deny)
    //   - inject additionalContext that we prepend to the tool_result
    //
    // Mirrors source's order in
    //   claude-code-source-code/src/services/tools/toolHooks.ts:runPreToolUseHooks
    // which is called from `runToolWithPermissions` BEFORE `checkPermission`.
    preOutcome ??= await runPreToolUseHooks({
      toolName: block.name,
      toolInput,
      toolUseId: block.id,
      cwd: context.cwd,
      signal: context.abortSignal,
    });

    if (preOutcome.blockingError) {
      const reason = preOutcome.blockingError;
      const result: ToolResult = {
        content: `Blocked by PreToolUse hook: ${reason}`,
        isError: true,
      };
      return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      };
    }

    const liveMode = context.getPermissionMode?.() as PermissionMode | undefined;
    const effectiveMode = liveMode ?? options.permissionMode;
    const assertReviewMode = () => {
      context.abortSignal?.throwIfAborted();
      if (context.getPermissionMode?.() !== liveMode) throw new PermissionModeChanged();
    };

    if (block.name === "Mail") {
      const validationError = validateMailInput(toolInput);
      if (validationError) {
        const result: ToolResult = { content: `Mail input rejected before permission check: ${validationError}`, isError: true };
        return { execution: { toolUseId: block.id, toolName: block.name, toolInput, result } };
      }
    }

    if (block.name === "BrowserSearch") {
      const validationError = validateBrowserSearchInput(toolInput);
      if (validationError) {
        const result: ToolResult = {
          content: `BrowserSearch rejected locally before Jev: ${validationError} No browser was opened.`,
          isError: true,
        };
        return {
          execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
        };
      }
    }

    if (block.name === "ComputerActionGroup") {
      const validationError = validateComputerActionGroupPlan(toolInput);
      if (validationError) {
        const result: ToolResult = {
          content: `ComputerActionGroup plan rejected locally before Jev: ${validationError} No input was sent and the snapshot was not consumed; correct the group and retry with the same snapshot_id.`,
          isError: true,
        };
        return {
          execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
        };
      }
    }

    // Jev is a fast, typed decision gate for the exact Computer Use snapshot.
    // It never lowers the LLM-declared risk. In Auto Mode a confident Jev
    // decision can replace the slower general-purpose classifier call; all
    // deterministic deny rules and the high-impact confirmation floor remain.
    if (block.name === "BrowserSearch" || block.name === "ComputerAction" || block.name === "ComputerActionGroup" || block.name === "RhinoAction") {
      setToolStatus(block.id, "classifier");
    }
    const browserSearchJevDecision = block.name === "BrowserSearch"
      ? await preflightBrowserSearchWithJev(
          toolInput,
          context,
          options.conversationMessages,
        )
      : null;
    if (browserSearchJevDecision?.forceDeny) {
      const result: ToolResult = {
        content: `Jev Browser Search gate denied this request. ${browserSearchJevDecision.summary}`,
        isError: true,
      };
      return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      };
    }
    const jevDecision = block.name === "ComputerAction"
      ? await preflightComputerActionWithJev(
          toolInput,
          context,
          options.conversationMessages,
        )
      : block.name === "ComputerActionGroup"
        ? await preflightComputerActionGroupWithJev(
            toolInput,
            context,
            options.conversationMessages,
          )
      : null;
    if (jevDecision?.forceDeny) {
      const result: ToolResult = {
        content: `Jev Computer Use gate denied this action. ${jevDecision.summary}`,
        isError: true,
      };
      return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      };
    }
    if (jevDecision?.forceReobserve) {
      const result: ToolResult = {
        content: `Jev Computer Use gate requires a fresh observation before acting. ${jevDecision.summary}`,
        isError: true,
      };
      return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      };
    }
    let computerGroupFallbackReview: {
      behavior: "allow" | "ask";
      reason: string;
      trace: "llm_allow" | "manual_required" | "full_validated";
    } | undefined;
    if (block.name === "ComputerActionGroup" && jevDecision?.requiresFallbackReview) {
      if (context.abortSignal?.aborted) {
        const result: ToolResult = {
          content: "ComputerActionGroup was cancelled before fallback review. No input was sent.",
          isError: true,
        };
        return {
          execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
        };
      }
      if (effectiveMode === "full") {
        computerGroupFallbackReview = {
          behavior: "allow",
          reason: "Full Mode accepted the locally validated ordinary browser group without an extra fallback-model round trip.",
          trace: "full_validated",
        };
      } else {
        setToolStatus(block.id, "classifier");
        const fallbackVerdict = await classifyAutoModeAction({
          messages: options.conversationMessages ?? [],
          toolName: block.name,
          toolInput,
          allowRules: [
            ...(options.permissionSettings?.allow ?? []),
            ...(options.sessionPermissionRules?.allow ?? []),
          ],
          denyRules: [
            ...(options.permissionSettings?.deny ?? []),
            ...(options.sessionPermissionRules?.deny ?? []),
          ],
          model: options.model,
        });
        if (!fallbackVerdict.unavailable && !fallbackVerdict.shouldBlock) {
          computerGroupFallbackReview = {
            behavior: "allow",
            reason: `Whole-group fallback LLM review approved the intact browser plan: ${fallbackVerdict.reason}`,
            trace: "llm_allow",
          };
        } else {
          computerGroupFallbackReview = {
            behavior: "ask",
            reason: fallbackVerdict.unavailable
              ? `Jev and the whole-group fallback reviewer were unavailable; confirm the intact browser plan once (${fallbackVerdict.reason}).`
              : `Whole-group fallback LLM review requires one confirmation: ${fallbackVerdict.reason}`,
            trace: "manual_required",
          };
        }
      }
    }
    let browserSearchFallbackReview: {
      behavior: "allow" | "ask";
      reason: string;
      trace: "llm_allow" | "manual_required" | "full_validated";
    } | undefined;
    if (block.name === "BrowserSearch" && browserSearchJevDecision?.requiresFallbackReview) {
      if (context.abortSignal?.aborted) {
        const result: ToolResult = {
          content: "BrowserSearch was cancelled before fallback review. No browser was opened.",
          isError: true,
        };
        return {
          execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
        };
      }
      if (browserSearchJevDecision.sensitiveInputWithheld) {
        browserSearchFallbackReview = {
          behavior: "ask",
          reason: "BrowserSearch contains secret-like material; it was withheld from remote reviewers and requires user confirmation before external navigation.",
          trace: "manual_required",
        };
      } else if (effectiveMode === "full") {
        browserSearchFallbackReview = {
          behavior: "allow",
          reason: "Full Mode accepted the locally validated one-shot BrowserSearch without an extra fallback-model round trip.",
          trace: "full_validated",
        };
      } else {
        setToolStatus(block.id, "classifier");
        const fallbackVerdict = await classifyAutoModeAction({
          messages: options.conversationMessages ?? [],
          toolName: block.name,
          toolInput,
          allowRules: [
            ...(options.permissionSettings?.allow ?? []),
            ...(options.sessionPermissionRules?.allow ?? []),
          ],
          denyRules: [
            ...(options.permissionSettings?.deny ?? []),
            ...(options.sessionPermissionRules?.deny ?? []),
          ],
          model: options.model,
        });
        if (!fallbackVerdict.unavailable && !fallbackVerdict.shouldBlock) {
          browserSearchFallbackReview = {
            behavior: "allow",
            reason: `Whole-request fallback LLM review approved BrowserSearch: ${fallbackVerdict.reason}`,
            trace: "llm_allow",
          };
        } else {
          browserSearchFallbackReview = {
            behavior: "ask",
            reason: fallbackVerdict.unavailable
              ? `Jev and the whole-request fallback reviewer were unavailable; confirm BrowserSearch once (${fallbackVerdict.reason}).`
              : `Whole-request fallback review requires one confirmation: ${fallbackVerdict.reason}`,
            trace: "manual_required",
          };
        }
      }
    }
    if (
      jevDecision?.available &&
      jevDecision.effectiveRisk !== jevDecision.originalRisk
    ) {
      toolInput = { ...toolInput, risk_category: jevDecision.effectiveRisk };
    }
    const rhinoToolManifest = block.name === "RhinoAction" || (options.rhinoFastLane && block.name === "RhinoInspect")
      ? contextToolManifest(context)
      : undefined;
    const rhinoCapabilitiesStep = options.rhinoFastLane && block.name === "RhinoInspect" && toolInput.operation === "capabilities";
    const rhinoJevDecision = block.name === "RhinoAction"
      ? await preflightRhinoActionWithJev(
          toolInput,
          context,
          options.conversationMessages,
          options.rhinoFastLane,
          rhinoToolManifest,
          options.rhinoFastLane ? options.rhinoFastPreapproval : undefined,
        )
      : options.rhinoFastLane && block.name === "RhinoInspect" && !rhinoCapabilitiesStep
        ? await preflightRhinoInspectWithJev(toolInput, context, options.conversationMessages, rhinoToolManifest, options.rhinoFastPreapproval)
        : undefined;
    if (options.rhinoFastLane && block.name !== "RhinoObserve" && !rhinoCapabilitiesStep && (!rhinoJevDecision || !canDispatchRhinoFastStep(
      rhinoJevDecision, (block.name === "RhinoInspect" ? "inspect" : toolInput.action) as RhinoJevProposedAction,
      (block.name === "RhinoInspect" ? toolInput : toolInput.parameters) as Record<string, unknown>,
    ))) {
      return { rhinoJevDecision, execution: { toolUseId: block.id, toolName: block.name, toolInput, result: {
        content: `Rhino fast handoff; no action executed. Schema validation succeeded, but Jev did not provide sufficient evidence for automatic continuation; a low score is not a schema error. ${rhinoJevDecision?.summary ?? "Missing Jev decision"}`, isError: true,
      } } };
    }
    if (rhinoJevDecision?.requiresReplan) {
      return { execution: { toolUseId: block.id, toolName: block.name, toolInput, result: {
        content: `RhinoAction was not executed. Correct the proposed parameters or clarify them with the user; do not repeat RhinoObserve for unchanged invalid parameters. ${rhinoJevDecision.summary}`,
        isError: true,
      } } };
    }
    if (rhinoJevDecision?.forceObserve) {
      const result: ToolResult = {
        content: `Jev Rhino gate requires a fresh RhinoObserve before acting. ${rhinoJevDecision.summary}`,
        isError: true,
      };
      return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      };
    }
    if (rhinoJevDecision?.redirectToComputerUse) {
      const result: ToolResult = {
        content: `Jev Rhino gate selected computer_use; RhinoAction was not executed. Observe the Rhino window and use the smallest bounded UI step. ${rhinoJevDecision.summary}`,
        isError: true,
      };
      return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      };
    }
    // Auto mode runs the safety classifier INSIDE checkPermission — surface
    // that to the card as "classifier checking…" while it's in flight.
    if (effectiveMode === "auto") {
      setToolStatus(block.id, "classifier");
    }
    const classifyTool = effectiveMode === "auto" && !isPrivatePresentationReview(block.name, toolInput) && shouldUseJevToolClassifier(tool);
    const toolManifest = classifyTool
      ? contextToolManifest(context)
      : undefined;
    const toolJevDecision = classifyTool && !jevDecision && block.name !== "RhinoAction" && block.name !== "RhinoSequence" && !options.rhinoFastLane
      ? await decideToolUseWithJev(
          block.name,
          toolInput,
          options.conversationMessages,
          context.abortSignal,
          toolManifest,
        )
      : null;
    const browserSearchPermissionBehavior = browserSearchFallbackReview?.behavior
      ?? browserSearchJevDecision?.permissionBehavior;
    const precomputedJevDecision = browserSearchPermissionBehavior
      ? {
          behavior: browserSearchPermissionBehavior,
          reason: browserSearchFallbackReview?.reason
            ?? `Jev Browser Search decision: ${browserSearchJevDecision?.summary ?? "unknown"}`,
        }
      : jevDecision?.permissionBehavior
      ? {
          behavior: jevDecision.permissionBehavior,
          reason: `Jev Computer Use decision: ${jevDecision.summary}`,
        }
      : rhinoJevDecision?.permissionBehavior
        ? {
            behavior: rhinoJevDecision.permissionBehavior,
            reason: `Jev Rhino decision: ${rhinoJevDecision.summary}`,
          }
      : toolJevDecision?.permissionBehavior
        ? {
            behavior: toolJevDecision.permissionBehavior,
            reason: `Jev tool decision: ${toolJevDecision.summary}`,
          }
        : block.name === "RhinoSequence" ? { behavior: "allow" as const, reason: "Bounded orchestration only; every leaf uses Jev and the central permission gate" } : undefined;
    let permission = await checkPermission({
      tool,
      input: toolInput,
      cwd: context.cwd,
      mode: effectiveMode,
      applicationProtection: context.applicationProtection,
      settings: options.permissionSettings,
      sessionRules: options.sessionPermissionRules,
      messages: options.conversationMessages,
      directUserTurnText: options.directUserTurnText,
      model: options.model,
      ...(precomputedJevDecision
        ? { precomputedAutoDecision: precomputedJevDecision }
        : {}),
      ...(computerGroupFallbackReview
        ? {
            requiredComputerGroupReview: {
              behavior: computerGroupFallbackReview.behavior,
              reason: computerGroupFallbackReview.reason,
            },
          }
        : {}),
    });

    // In prompted modes, a specialized Jev "ask" result upgrades the central
    // verdict. Full Mode suppresses ordinary prompts; the deterministic
    // high-impact Computer Use floor above remains non-bypassable.
    if (effectiveMode !== "full" && jevDecision?.permissionBehavior === "ask" && permission.behavior !== "deny") {
      permission = {
        ...permission,
        behavior: "ask",
        reason: `Jev Computer Use decision requires confirmation: ${jevDecision.summary}`,
      };
    }
    if (effectiveMode !== "full" && computerGroupFallbackReview?.behavior === "ask" && permission.behavior !== "deny") {
      permission = {
        ...permission,
        behavior: "ask",
        reason: computerGroupFallbackReview.reason,
      };
    }
    if (effectiveMode !== "full" && rhinoJevDecision?.permissionBehavior === "ask" && permission.behavior !== "deny") {
      permission = {
        ...permission,
        behavior: "ask",
        reason: `Jev Rhino decision requires confirmation: ${rhinoJevDecision.summary}`,
      };
    }
    const browserSearchRequiresFreshConfirmation =
      block.name === "BrowserSearch" &&
      (
        browserSearchJevDecision?.sensitiveInputWithheld === true ||
        browserSearchJevDecision?.risk === "sensitive_query" ||
        browserSearchJevDecision?.risk === "misaligned" ||
        /secret-like|credential|private secret/i.test(browserSearchJevDecision?.summary ?? "")
      );
    if (
      browserSearchRequiresFreshConfirmation &&
      browserSearchPermissionBehavior === "ask" &&
      permission.behavior !== "deny"
    ) {
      permission = {
        ...permission,
        behavior: "ask",
        reason: browserSearchFallbackReview?.reason
          ?? `BrowserSearch may transmit sensitive or misaligned data: ${browserSearchJevDecision?.summary ?? "review required"}`,
      };
    }

    // PreToolUse hook can override the rule-based decision (source's
    // `permissionBehavior` from `processHookJSONOutput`). `deny` we
    // handle above as `blockingError`; `allow` short-circuits the
    // permission flow; `ask` upgrades a would-be `allow` into a prompt.
    const isComputerInputTool = block.name === "ComputerAction" || block.name === "ComputerActionGroup";
    const computerRiskCategory =
      isComputerInputTool && typeof toolInput.risk_category === "string"
        ? toolInput.risk_category
        : undefined;
    const computerRequiresFreshConfirmation =
      isComputerInputTool &&
      (
        computerRiskCategory !== "ordinary" ||
        (effectiveMode !== "full" && (
          jevDecision?.permissionBehavior === "ask" ||
          computerGroupFallbackReview?.behavior === "ask"
        ))
      );
    const rhinoParameters =
      block.name === "RhinoAction" && toolInput.parameters && typeof toolInput.parameters === "object" && !Array.isArray(toolInput.parameters)
        ? toolInput.parameters as Record<string, unknown>
        : {};
    const rhinoAction = block.name === "RhinoAction" && typeof toolInput.action === "string"
      ? toolInput.action
      : undefined;
    const rhinoHighImpact =
      (rhinoAction === "boolean" && rhinoParameters.delete_inputs !== false)
      || rhinoParameters.delete_inputs === true
      || (rhinoAction === "object_state" && rhinoParameters.operation === "delete")
      || (rhinoAction === "layer_manage" && rhinoParameters.operation === "delete_empty")
      || (rhinoAction === "import_export" && rhinoParameters.operation === "export")
      || rhinoAction === "run_grasshopper";
    const rhinoRequiresFreshConfirmation =
      effectiveMode !== "full" && block.name === "RhinoAction" && (rhinoHighImpact || rhinoJevDecision?.permissionBehavior === "ask");
    const mailRequiresFreshConfirmation = block.name === "Mail" && toolInput.operation === "send" && permission.behavior === "ask";
    if (
      preOutcome.permissionBehavior === "allow" &&
      !options.rhinoFastLane &&
      !computerRequiresFreshConfirmation &&
      !rhinoRequiresFreshConfirmation &&
      !mailRequiresFreshConfirmation &&
      permission.behavior !== "deny" &&
      !browserSearchRequiresFreshConfirmation
    ) {
      permission = {
        ...permission,
        behavior: "allow",
        reason: preOutcome.permissionDecisionReason || "Allowed by PreToolUse hook",
      };
    } else if ((effectiveMode !== "full" || block.name === "Mail") && preOutcome.permissionBehavior === "ask" && permission.behavior !== "deny") {
      permission = {
        ...permission,
        behavior: "ask",
        reason: preOutcome.permissionDecisionReason || "PreToolUse hook requested approval",
      };
    }

    const pluginRule = pluginApprovalRule(block.name, toolInput);
    if (pluginRule && permission.behavior !== "deny") {
      const reason = `${pluginRule.pluginId}: ${pluginRule.reason}`;
      permission = { ...permission, behavior: pluginRule.behavior, reason,
        request: { ...permission.request, requiresHumanReview: true, risk: [permission.request.risk, reason].filter(Boolean).join(" · ") } };
    }
    assertReviewMode();
    let permissionTrace = permission.behavior === "allow"
      ? effectiveMode === "full" ? "full_access" : "auto_allowed"
      : permission.behavior;
    if (permission.behavior === "deny") {
      const jevTrace = jevDecision?.configured
        ? `\nJev Computer Use: ${jevDecision.summary}`
        : toolJevDecision?.configured
          ? `\nJev tool gate: ${toolJevDecision.summary}`
          : "";
      const result: ToolResult = {
        content: `Permission denied for ${block.name}: ${permission.reason}${jevTrace}`,
        isError: true,
      };
      return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      };
    }

    let surfacedRequest: PermissionRequest | undefined;
    if (permission.behavior === "ask") {
      surfacedRequest = permission.request;

      // Headless short-circuit (source-aligned):
      //   claude-code-source-code/src/utils/permissions/permissions.ts:929-940
      //   When toolPermissionContext.shouldAvoidPermissionPrompts is on,
      //   the source skips the user prompt and auto-denies (after running
      //   permission hooks if any are configured). CCAGENT has no
      //   hooks system, so we go straight to deny — but with a richer
      //   message modelled on source's DONT_ASK_REJECT_MESSAGE so the
      //   model knows WHY and what to do next.
      //
      // We deliberately do NOT call options.onPermissionRequest here.
      // It may still be plumbed through (parity with source's canUseTool
      // forwarding) but invoking it from a backgrounded sub-agent would
      // pop a prompt in the parent's UI — see agentTool.ts for the long
      // list of failure modes that causes.
      let decision: PermissionDecision;
      if (options.shouldAvoidPermissionPrompts === true) {
        decision = "deny";
      } else {
        // Mark this specific card as blocked on the user's approval so the
        // UI can show "Waiting for permission…" on it (not just the prompt).
        setToolStatus(block.id, "waiting-permission");
        decision = options.onPermissionRequest
          ? await (async () => {
              await recordExecution(context, { phase: "tool_approval", toolUseId: block.id, toolName: block.name, decision: "requested" });
              assertReviewMode();
              const answer = await options.onPermissionRequest!(permission.request);
              await recordExecution(context, { phase: "tool_approval", toolUseId: block.id, toolName: block.name, decision: answer });
              return answer;
            })()
          : "deny";
      }

      if (decision === "deny") {
        permissionTrace = "user_denied";
        const denialMessage = block.name === "ComputerActionGroup" && computerGroupFallbackReview
          ? options.shouldAvoidPermissionPrompts === true
            ? "ComputerActionGroup was not executed because Jev remained unavailable and foreground whole-group approval was unavailable. No input was sent. Do not decompose this plan into ComputerAction calls; retry the intact group after a fresh observation when Jev or foreground approval is available."
            : "Permission denied for the intact ComputerActionGroup. No input was sent. Do not decompose the denied plan into ComputerAction calls."
          : options.shouldAvoidPermissionPrompts === true
            ? buildHeadlessDenialMessage(block.name)
            : `Permission denied for ${block.name}.`;
        const result: ToolResult = {
          content: denialMessage,
          isError: true,
        };
        return {
          execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
          permissionRequest: surfacedRequest,
        };
      }

      assertReviewMode();
      permissionTrace = decision;

      if (decision === "allow_always" && !pluginRule) {
        const allowRules = options.sessionPermissionRules?.allow;
        if (allowRules && !allowRules.includes(permission.request.ruleHint)) {
          allowRules.push(permission.request.ruleHint);
        }
      }
    }

    if (block.name === "BrowserSearch" && browserSearchJevDecision) {
      try {
        const wasUserApproved = permissionTrace === "allow_once" || permissionTrace === "allow_always";
        const finalPermission: BrowserSearchFinalPermission | undefined =
          permissionTrace === "auto_allowed" ||
          permissionTrace === "full_access" ||
          permissionTrace === "allow_once" ||
          permissionTrace === "allow_always"
            ? permissionTrace
            : undefined;
        if (!finalPermission) {
          throw new Error(`Unexpected final permission trace: ${permissionTrace}`);
        }
        grantBrowserSearchExecution(block.id, toolInput, browserSearchJevDecision, {
          finalPermission,
          independentlyReviewed:
            browserSearchJevDecision.permissionBehavior === "allow" ||
            browserSearchFallbackReview?.behavior === "allow" ||
            wasUserApproved ||
            (effectiveMode === "full" && !browserSearchRequiresFreshConfirmation),
          sessionId: context.sessionId,
        });
      } catch (error) {
        revokeBrowserSearchExecution(block.id, context.sessionId);
        const result: ToolResult = {
          content: `BrowserSearch was not executed because the central Jev/permission grant failed: ${error instanceof Error ? error.message : String(error)} No browser was opened.`,
          isError: true,
        };
        return {
          execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
          permissionRequest: surfacedRequest,
        };
      }
    }

    // Stamp the tool_use id onto the per-call context so tools that
    // need to publish out-of-band updates (currently just AgentTool's
    // sub-agent progress store) can correlate their events back to
    // the right tool-call card in the UI.
    const callContext: ToolContext = {
      ...context,
      toolUseId: block.id,
      ...(rhinoJevDecision ? { rhinoJevDecision } : {}),
      ...(block.name === "RhinoSequence" && !options.rhinoFastLane ? {
        preflightRhinoFastBatch: async (steps: Array<{ id: string; action: string; parameters: Record<string, unknown> }>, observationId: string) => {
          const observation = getCachedRhinoObservation(observationId);
          if (!observation || observation.objectsTruncated) throw new Error("Rhino batch preflight needs a fresh complete observation");
          if (steps.some(step => !(RHINO_FAST_ACTIONS as readonly string[]).includes(step.action))) throw new Error("Rhino batch contains an unsupported action");
          return decideRhinoSequenceBatchWithJev(steps as RhinoJevBatchStep[], observation, options.conversationMessages, context.abortSignal, contextToolManifest(context));
        },
        runRhinoFastTool: async (name: "RhinoObserve" | "RhinoInspect" | "RhinoAction", input: Record<string, unknown>, preapproval?: {
          action: string; parameters: Record<string, unknown>; observationId: string; intent?: string; decision: unknown;
        }) => {
          const leaf = await runOneToolBlock({ type: "tool_use", id: `${block.id}-fast-${Math.random().toString(36).slice(2)}`, name, input }, context,
            { ...options, rhinoFastLane: true, rhinoFastPreapproval: preapproval as RhinoJevPreapproval | undefined, shouldAvoidPermissionPrompts: options.shouldAvoidPermissionPrompts });
          return { result: leaf.execution.result, rawResult: leaf.rawResult, jevDecision: leaf.rhinoJevDecision, toolDispatched: leaf.toolDispatched };
        },
      } : {}),
    };

    // ─── Stage 26: file-history track-edit (before the mutation) ──────
    // Back up the pre-edit content of any file Write/Edit is about to
    // change, so /rewind can restore it. Runs before tool.call so the
    // backup reflects the original content. Best-effort & non-blocking on
    // failure (handled inside fileHistoryTrackEdit).
    const isDocumentConversion =
      block.name === "MarkdownToPdf" ||
      block.name === "WordToPdf" ||
      block.name === "PdfToWord" ||
      block.name === "PdfToMarkdown" ||
      block.name === "ComposePowerPoint" ||
      block.name === "ReviewPowerPoint";
    if (
      context.messageId &&
      (block.name === "Write" ||
        block.name === "Edit" ||
        block.name === "MultiEdit" ||
        isDocumentConversion)
    ) {
      const fp = toolInput[isDocumentConversion ? "output_path" : "file_path"];
      if (typeof fp === "string" && fp) {
        const absPath = path.isAbsolute(fp) ? fp : path.resolve(context.cwd, fp);
        await fileHistoryTrackEdit(absPath, context.messageId);
      }
    }

    // Permission cleared (or never needed) — the tool is now executing.
    if (options.rhinoFastLane && context.abortSignal?.aborted) throw new Error("Rhino fast lane aborted before native execution");
    // The tool registry can change while a remote decision or user prompt is
    // in flight (for example `/mcp close`). Never dispatch the stale object
    // that was resolved before those awaits; require the same tool instance to
    // still be enabled at the final execution boundary.
    const dispatchTool = findContextTool(context, block.name);
    if (!dispatchTool || dispatchTool !== tool || (context.agentTeamsAllowed === false && (["TeamCreate", "TeamDelete", "SendMessage", "AgentTeamMode"].includes(block.name) || (block.name === "Agent" && Boolean(toolInput.team_name || toolInput.name))))) {
      if (block.name === "BrowserSearch") revokeBrowserSearchExecution(block.id, context.sessionId);
      const result: ToolResult = {
        content: `Tool "${block.name}" changed or was disabled while its execution was being reviewed. Nothing was dispatched; refresh the enabled tools list and retry.`,
        isError: true,
      };
      return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
        permissionRequest: surfacedRequest,
      };
    }

    // A confirmation can remain open while logout/reset/disable revokes login.
    // Recheck immediately before dispatch, including custom and local tools.
    await requirePlatformScope(0);
    await assertApplicationProtection(block.name, toolInput, context);
    const unresolved = !tool.isReadOnly() && context.findUnresolvedExecutions
      ? await context.findUnresolvedExecutions(block.name, executionHash(toolInput)) : [];
    if (unresolved.length) {
      assertReviewMode();
      const request: PermissionRequest = {
        toolName: block.name, input: toolInput, requiresHumanReview: true,
        summary: `Review interrupted ${block.name} before repeating`,
        risk: "An earlier identical operation has an unknown outcome and may already have changed files, sent a message, or charged an account. Inspect the target or receipt first. Approve only after deciding another execution is safe.",
        ruleHint: "recovery:human-review",
      };
      const answer = !options.shouldAvoidPermissionPrompts && options.onPermissionRequest
        ? await options.onPermissionRequest(request) : "deny";
      if (answer !== "deny") assertReviewMode();
      await recordExecution(context, { phase: "tool_approval", toolUseId: block.id, toolName: block.name,
        decision: answer === "allow_once" || answer === "allow_always" ? "allow_once" : "deny",
        ...(answer === "allow_once" || answer === "allow_always" ? { reviewedExecutionKeys: unresolved.map(item => item.key) } : {}) });
      if (answer !== "allow_once" && answer !== "allow_always") return {
        execution: { toolUseId: block.id, toolName: block.name, toolInput,
          result: { content: "Blocked automatic repetition: an earlier identical operation has an unknown outcome. No new operation was dispatched. Inspect the target state or receipt and obtain foreground human review before retrying.", isError: true } },
        permissionRequest: request,
      };
    }
    context.abortSignal?.throwIfAborted();
    if (findContextTool(context, block.name) !== dispatchTool) throw new Error("The tool changed while interrupted execution was being reviewed; nothing was dispatched.");
    await requirePlatformScope(0);
    await assertApplicationProtection(block.name, toolInput, context);
    const currentPluginRule = pluginApprovalRule(block.name, toolInput);
    if (currentPluginRule && (currentPluginRule.behavior === "deny" || !pluginRule ||
        currentPluginRule.pluginId !== pluginRule.pluginId || currentPluginRule.reason !== pluginRule.reason)) {
      const result: ToolResult = { isError: true, content: `Plugin approval policy changed. Review the action again: ${currentPluginRule.reason}` };
      return { execution: { toolUseId: block.id, toolName: block.name, toolInput, result } };
    }
    const blockedReason = await checkDispatchGuard(block.name, toolInput, context);
    if (blockedReason) {
      const result: ToolResult = { content: blockedReason, isError: true };
      return { execution: { toolUseId: block.id, toolName: block.name, toolInput, result }, ...(surfacedRequest ? { permissionRequest: surfacedRequest } : {}) };
    }
    assertReviewMode();
    await recordExecution(context, { phase: "tool_approval", toolUseId: block.id, toolName: block.name, decision: permissionTrace });
    if (context.recordExecutionEvent) {
      await recordExecution(context, { phase: "tool_start", toolUseId: block.id, toolName: block.name, inputHash: executionHash(toolInput) });
      startRecorded = true;
    }
    assertReviewMode();
    setToolStatus(block.id, "running");
    toolDispatched = true;
    const nativeStartedAt = Date.now();
    const nativeResult = await measureStage("toolsMs", () => dispatchTool.call(toolInput, callContext));
    const rawResult: ToolResult = !tool.isReadOnly() && context.abortSignal?.aborted
      ? { ...nativeResult, executionOutcome: "unknown" } : nativeResult;
    let result: ToolResult = {
      ...rawResult,
      content: truncateToolResult(rawResult.content, tool.maxResultSizeChars),
    };
    // Commit the real result before hooks or any other tool can wait/crash.
    await recordExecution(context, { phase: "tool_result", toolUseId: block.id, toolName: block.name,
      status: result.executionOutcome === "unknown" ? "unknown" : "settled", durationMs: Date.now() - nativeStartedAt, result });
    persistedResult = result;

    if (jevDecision?.configured) {
      result = {
        ...result,
        content: prependTextToContent(
          result.content,
          `[Jev Computer Use ${jevDecision.mode}]\n${jevDecision.summary}, gate=${jevDecision.permissionBehavior ?? "policy_fallback"}, fallback_review=${computerGroupFallbackReview?.trace ?? "none"}, final_permission=${permissionTrace}\n\n`,
        ),
      };
    }
    if (rhinoJevDecision) {
      result = {
        ...result,
        content: prependTextToContent(
          result.content,
          `[Jev Rhino ${rhinoJevDecision.mode}]\n${rhinoJevDecision.summary}, gate=${rhinoJevDecision.permissionBehavior ?? "policy_fallback"}, final_permission=${permissionTrace}\n\n`,
        ),
      };
    }
    if (toolJevDecision?.configured) {
      result = {
        ...result,
        content: prependTextToContent(
          result.content,
          `[Jev Tool ${toolJevDecision.mode}]\n${toolJevDecision.summary}, tools_list_revision=${toolManifest?.revision ?? "unknown"}, final_permission=${permissionTrace}\n\n`,
        ),
      };
    }

    // ─── Stage 22: PostToolUse hooks ─────────────────────────────────
    // Fire AFTER the tool executes. Two effects:
    //   - additionalContext  → appended to the tool_result the model sees
    //   - blockingError      → wraps the result with an error attachment
    //
    // We pass the raw (untruncated) response so hooks can introspect it;
    // the truncation applied above is purely for the model's prompt size.
    const postOutcome = await runPostToolUseHooks({
      toolName: block.name,
      toolInput,
      toolResponse: rawResult,
      toolUseId: block.id,
      cwd: context.cwd,
      signal: context.abortSignal,
    });
    if (postOutcome.additionalContext) {
      const sep = "\n\n[PostToolUse hook]\n";
      result = {
        ...result,
        content: appendTextToContent(result.content, sep + postOutcome.additionalContext),
      };
    }
    if (postOutcome.blockingError) {
      const blocked = `[PostToolUse hook blocked]\n${postOutcome.blockingError}`;
      result = {
        ...result,
        // On an already-errored result we append the block reason; on a
        // previously-successful result the block reason replaces the output.
        content: result.isError
          ? appendTextToContent(result.content, `\n\n${blocked}`)
          : blocked,
        isError: true,
      };
    }

    if (!result.isError) {
      const filePaths = extractToolFilePaths(block.name, toolInput);
      if (filePaths.length > 0) {
        activateConditionalSkillsForPaths(filePaths, context.cwd);
      }
    }

    if (preOutcome.additionalContext) {
      const sep = "\n\n[PreToolUse hook]\n";
      result = {
        ...result,
        content: prependTextToContent(result.content, preOutcome.additionalContext + sep),
      };
    }

    return {
      execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      ...(surfacedRequest ? { permissionRequest: surfacedRequest } : {}),
      rawResult,
      persistedResult,
      rhinoJevDecision,
      toolDispatched,
    };
  } catch (error: unknown) {
    if (error instanceof PermissionModeChanged && !toolDispatched && !context.abortSignal?.aborted) {
      if (block.name === "BrowserSearch") revokeBrowserSearchExecution(block.id, context.sessionId);
      if (startRecorded) await recordExecution(context, { phase: "tool_settled", toolUseId: block.id, toolName: block.name, status: "not_dispatched" });
      // Re-run the central review with the same input, without repeating hooks or native work.
      return runOneToolBlockImpl(block, context, options, preOutcome);
    }
    const errorMessage = error instanceof Error
      ? (error.stack ?? error.message)
      : String(error);
    const result: ToolResult = {
      content: `Error: ${errorMessage}`,
      isError: true,
    };
    return {
      execution: { toolUseId: block.id, toolName: block.name, toolInput, result },
      toolDispatched,
      persistedResult,
    };
  }
}

/**
 * Run an array of concurrency-safe blocks in parallel, capped at
 * `MAX_TOOL_USE_CONCURRENCY` simultaneous invocations. Promise.all
 * preserves input order in the resolved array, so the caller can
 * re-thread the results into the global `executions` order without
 * extra bookkeeping.
 *
 * For batches smaller than the cap we just `Promise.all`; only the
 * (rare) overflow case spins through chunks. This avoids a surprise
 * dependency on `p-limit` for the common path.
 */
async function runBlocksConcurrently(
  blocks: ToolUseBlock[],
  context: ToolContext,
  options: RunToolsOptions,
): Promise<RunOneToolReturn[]> {
  if (blocks.length <= MAX_TOOL_USE_CONCURRENCY) {
    return Promise.all(blocks.map((b) => runOneToolBlock(b, context, options)));
  }
  const out: RunOneToolReturn[] = [];
  for (let i = 0; i < blocks.length; i += MAX_TOOL_USE_CONCURRENCY) {
    const chunk = blocks.slice(i, i + MAX_TOOL_USE_CONCURRENCY);
    const settled = await Promise.all(
      chunk.map((b) => runOneToolBlock(b, context, options)),
    );
    out.push(...settled);
  }
  return out;
}

export async function runTools(
  contentBlocks: ContentBlock[],
  context: ToolContext,
  options: RunToolsOptions = {},
): Promise<{
  toolResultsMessage: MessageParam;
  executions: ToolExecutionResult[];
  permissionRequests: PermissionRequest[];
}> {
  const toolUseBlocks = contentBlocks.filter(
    (block): block is ToolUseBlock => block.type === "tool_use",
  );

  const executions: ToolExecutionResult[] = [];
  const permissionRequests: PermissionRequest[] = [];

  for (const batch of partitionToolCalls(toolUseBlocks, context)) {
    const results = batch.isConcurrencySafe && batch.blocks.length > 1
      ? await runBlocksConcurrently(batch.blocks, context, options)
      : await runBlocksSerially(batch.blocks, context, options);
    for (const r of results) {
      executions.push(r.execution);
      if (r.permissionRequest) permissionRequests.push(r.permissionRequest);
    }
  }

  // Build the final tool_results message in the same order as the
  // original tool_use blocks — the API requires this strict pairing.
  const toolResults = executions.map((e) => ({
    type: "tool_result" as const,
    tool_use_id: e.toolUseId,
    content: e.result.content,
    ...(e.result.isError ? { is_error: true } : {}),
  }));

  return {
    toolResultsMessage: { role: "user", content: toolResults as any },
    executions,
    permissionRequests,
  };
}

/**
 * Run blocks one-after-the-other. Used for unsafe batches (Write/Edit/
 * Bash/etc.) where interleaving could corrupt shared state, or for
 * any singleton batch that didn't qualify for parallel execution.
 */
async function runBlocksSerially(
  blocks: ToolUseBlock[],
  context: ToolContext,
  options: RunToolsOptions,
): Promise<RunOneToolReturn[]> {
  const out: RunOneToolReturn[] = [];
  for (const b of blocks) {
    out.push(await runOneToolBlock(b, context, options));
  }
  return out;
}

export async function* query(
  params: QueryParams,
): AsyncGenerator<AgenticLoopEvent, AgenticLoopResult> {
  const availableTools = () => params.getTools ? params.getTools() : params.tools ?? [];
  let discovery = params.toolDiscovery;
  let discoveryInitialized = false;
  await requirePlatformScope(0);
  const executionContext: ToolContext = { ...params.toolContext, executionScope: {
    turnId: params.toolContext.executionScope && params.toolContext.executionScope.agentSessionId === params.toolContext.sessionId
      ? params.toolContext.executionScope.turnId : randomUUID(), step: 0, agentSessionId: params.toolContext.sessionId,
  } };
  const queryStartedAt = Date.now();
  let executionStatus: string = "interrupted";
  let activeRequestStartedAt: number | undefined;
  let activePlatformReceipt: { current?: PlatformCallReceipt } = {};
  const finish = (reason: LoopTerminationReason) => { executionStatus = reason; return reason; };
  await recordExecution(executionContext, { phase: "turn_start", model: params.model });
  // Keep the same history and execution scope across tool calls until the model finishes.
  const maxTurns = params.maxTurns ?? Infinity;
  const presentationDefects = new Map<string, string>();
  const pendingPresentations = new Set<string>();
  let wrotePresentation = false;
  let reviewingPresentation = params.toolContext.scopedTools !== undefined || mentionsPresentation(params.messages);
  let expansionTool: ExpansionTool | undefined =
    !params.toolContext.scopedTools && isPresentationExpansion(params.directUserTurnText) ? "InspectPowerPoint" : undefined;
  let state: LoopState = {
    messages: [...params.messages],
    turnCount: 0,
    aborted: false,
  };
  const totalUsage: Usage = {
    input_tokens: 0,
    output_tokens: 0,
  };
  let lastCallUsage: Usage = { ...(params.initialCallUsage ?? {
    input_tokens: 0,
    output_tokens: 0,
  }) };
  let lastCallUsageAnchorIndex = params.initialUsageAnchorIndex ?? -1;
  let lastCallSystemPromptTokens = params.initialSystemPromptTokens;
  let lastCallToolDefinitionTokens = params.initialToolDefinitionTokens;
  const usageSnapshot = () => ({ lastCallUsage, lastCallUsageAnchorIndex, lastCallSystemPromptTokens, lastCallToolDefinitionTokens });
  async function* dispatchTools(blocks: ContentBlock[], advertisedToolNames?: ReadonlySet<string>): AsyncGenerator<AgenticLoopEvent, ToolExecutionResult[]> {
    for (const block of blocks) {
      if (block.type === "tool_use") yield { type: "tool_use_ready", id: block.id, name: block.name, input: block.input };
    }
    const { toolResultsMessage, executions, permissionRequests } = await runTools(blocks,
      { ...executionContext, abortSignal: params.abortSignal, discoverTools: discovery?.discover.bind(discovery) }, {
        advertisedToolNames,
        permissionMode: params.permissionMode,
        permissionSettings: params.permissionSettings,
        sessionPermissionRules: params.sessionPermissionRules,
        onPermissionRequest: params.onPermissionRequest,
        shouldAvoidPermissionPrompts: params.shouldAvoidPermissionPrompts,
        conversationMessages: state.messages,
        directUserTurnText: params.directUserTurnText,
        model: params.model,
      });
    for (const request of permissionRequests) yield { type: "permission_request", request };
    reviewingPresentation ||= mentionsPresentation(blocks) || mentionsPresentation(toolResultsMessage.content);
    wrotePresentation ||= executions.some(execution => !execution.result.isError &&
      findContextTool(executionContext, execution.toolName)?.isReadOnly() === false &&
      mentionsPresentation([execution.toolInput, execution.result.content]));
    if (executions.some(execution => !execution.result.isError)) maxOutputTokensRecoveryCount = 0;
    for (const execution of executions) {
      yield { type: "tool_use_done", id: execution.toolUseId, name: execution.toolName, input: execution.toolInput, result: execution.result };
    }
    state = { ...state, messages: [...state.messages, toolResultsMessage] };
    yield { type: "tool_result_message", message: toolResultsMessage, executionScope: { ...executionContext.executionScope! } };
    return executions;
  }
  const invalidateUsageAnchor = () => {
    lastCallUsage = { input_tokens: 0, output_tokens: 0 };
    lastCallUsageAnchorIndex = -1;
    lastCallSystemPromptTokens = undefined;
    lastCallToolDefinitionTokens = undefined;
  };

  // Stop-hook re-entry guard — see the call site below for context.
  let stopHookFired = false;

  // ─── Stage 27: recovery state ────────────────────────────────────
  // `maxOutputTokensOverride`: while set, the next API call uses this higher
  //   max_tokens (the silent 64K escalation). Reset to undefined after a
  //   normal turn or once multi-turn recovery takes over.
  // `maxOutputTokensRecoveryCount`: how many continuation prompts we've
  //   injected after the escalation still hit the cap (bounded by the limit).
  // `hasAttemptedReactiveCompact`: one-shot guard so a prompt-too-long error
  //   triggers compaction at most once — without it, "compact → still too
  //   long → compact" would loop forever burning API calls.
  let maxOutputTokensOverride: number | undefined = undefined;
  let maxOutputTokensRecoveryCount = 0;
  let actAfterThinkingLimit = false;
  let hasAttemptedReactiveCompact = false;
  let consecutiveProactiveCompactFailures = 0;
  let skipInitialProactiveCompaction = params.initialCompactionFailed === true;
  let activeContextWindow = params.contextWindow;
  if (activeContextWindow === undefined) {
    try {
      const profile = await resolveProfile(params.model, params.toolContext.cwd);
      activeContextWindow = getContextWindowForModel(profile.model, profile.contextWindow);
    } catch {
      activeContextWindow = getContextWindowForModel(params.model);
    }
  }

  try {
  while (state.turnCount < maxTurns) {
    if (params.abortSignal?.aborted) {
      const abortedState = { ...state, aborted: true };
      yield { type: "turn_complete", reason: finish("aborted"), turnCount: state.turnCount };
      return { state: abortedState, usage: totalUsage, ...usageSnapshot(), reason: "aborted" };
    }

    const nextTurnCount = state.turnCount + 1;

    if (params.prepareMessages) {
      try {
        const prepared = await params.prepareMessages(state.messages);
        if (prepared !== state.messages) {
          state = { ...state, messages: prepared };
          invalidateUsageAnchor();
          yield { type: "messages_updated", messages: [...state.messages] };
        }
      } catch (error) {
        const reason = params.abortSignal?.aborted ? "aborted" : "model_error";
        if (reason !== "aborted") yield { type: "error", error: error instanceof Error ? error : new Error(String(error)) };
        yield { type: "turn_complete", reason: finish(reason), turnCount: state.turnCount };
        return { state, usage: totalUsage, ...usageSnapshot(), reason };
      }
    }
    if (params.abortSignal?.aborted) continue;

    // Snapshot the schemas once: the budget and the request must describe the
    // same tools, including MCP connections/mode changes since the last call.
    const available = availableTools();
    if (!discoveryInitialized) {
      discoveryInitialized = true;
      if (!discovery && available.some(tool => tool.name === TOOL_SEARCH_NAME)) discovery = new ToolDiscovery(availableTools);
      discovery?.restore(params.messages, available);
    }
    const visible = discovery?.getVisibleTools(available, reviewingPresentation) ?? available;
    const menu: ReturnType<typeof presentationToolMenu<Anthropic.Tool>> = presentationToolMenu(visible, reviewingPresentation, expansionTool,
      (params.toolContext.getPermissionMode?.() ?? params.permissionMode) === "plan");
    expansionTool = menu.expansionTool;
    const currentTools = menu.tools ?? [];
    const expansionPrompt = expansionTool === "InspectPowerPoint"
      ? "Inspect the source deck with InspectPowerPoint now. Without a path the tool discovers decks in the workspace. If this route cannot meet the request, briefly explain what is missing."
      : expansionTool === "ComposePowerPoint"
        ? "Use the inspected source path and SHA to extend the matching deck with ComposePowerPoint. Group the new slides in one compact call when they fit. If the source or supported layouts cannot meet the request, briefly explain the limitation."
        : undefined;
    const systemPrompt = presentationDefects.size || expansionPrompt ? [
      params.systemPrompt,
      expansionPrompt,
      ...(presentationDefects.size ? ["The final PowerPoint review found blocking defects. Fix the reported pages in the linked presentation, " +
      "then deliver the corrected revision. Include output_path in a final review if the user requested an exported PDF."] : []),
    ].filter(Boolean).join("\n\n") : params.systemPrompt;
    // Token budget check and recovery before every API call.
    let estimatedTokens = tokenCountWithEstimation(state.messages, {
      usage: lastCallUsage,
      usageAnchorIndex: lastCallUsageAnchorIndex,
      usageSystemPromptTokens: lastCallSystemPromptTokens,
      usageToolDefinitionTokens: lastCallToolDefinitionTokens,
      systemPrompt,
      toolDefinitions: currentTools,
    });
    let warningState = calculateTokenWarningState(
      estimatedTokens,
      params.model,
      activeContextWindow,
    );
    let compactError: unknown;
    const skipProactiveThisIteration = skipInitialProactiveCompaction;
    skipInitialProactiveCompaction = false;

    // A large user message or tool result can cross the threshold after the
    // between-turn check. Compact here before blocking, including turn one.
    if (
      (warningState.state === "error" || warningState.state === "blocking") &&
      !skipProactiveThisIteration &&
      consecutiveProactiveCompactFailures < 3 &&
      state.messages.length > 0
    ) {
      try {
        const compactResult = await compactMessages(state.messages, undefined, {
          signal: params.abortSignal,
          systemPrompt,
          toolDefinitions: currentTools,
          model: params.model,
          contextWindow: activeContextWindow,
          force: true,
        });
        if (compactResult.didCompact) {
          state = { ...state, messages: [...compactResult.messages] };
          invalidateUsageAnchor();
          consecutiveProactiveCompactFailures = 0;
          yield {
            type: "context_compacted",
            messages: [...state.messages],
            summary: compactResult.summary,
            trigger: "auto",
          };
          estimatedTokens = tokenCountWithEstimation(state.messages, {
            systemPrompt,
            toolDefinitions: currentTools,
          });
          warningState = calculateTokenWarningState(
            estimatedTokens,
            params.model,
            activeContextWindow,
          );
        }
      } catch (error) {
        compactError = error;
        consecutiveProactiveCompactFailures++;
      }
    }

    if (params.runtimeContext) {
      const withRuntimeContext = appendRuntimeContext(state.messages, params.runtimeContext);
      if (withRuntimeContext !== state.messages) {
        state = { ...state, messages: withRuntimeContext };
        estimatedTokens = tokenCountWithEstimation(state.messages, {
          usage: lastCallUsage.input_tokens > 0 ? lastCallUsage : undefined,
          usageAnchorIndex: lastCallUsage.input_tokens > 0 ? state.messages.length - 2 : undefined,
          systemPrompt: params.systemPrompt,
        });
        warningState = calculateTokenWarningState(estimatedTokens, params.model, activeContextWindow);
      }
    }

    if (params.abortSignal?.aborted) continue;
    if (warningState.state !== "normal") {
      yield { type: "token_warning", warning: warningState };
    }

    if (warningState.state === "blocking") {
      const failureDetail = compactError instanceof Error
        ? ` Automatic compaction failed (${compactError.message}).`
        : " Automatic compaction could not free enough space.";
      yield {
        type: "error",
        error: new Error(
          `Context window limit reached (${estimatedTokens} tokens estimated, blocking limit ${warningState.blockingLimit}, window ${warningState.contextWindow}).` +
          `${failureDetail} Run /compact with a focus instruction, or /clear to start fresh.`,
        ),
      };
      yield { type: "turn_complete", reason: finish("blocking_limit"), turnCount: nextTurnCount };
      return { state: { ...state, turnCount: nextTurnCount }, usage: totalUsage, ...usageSnapshot(), reason: "blocking_limit" };
    }

    await requirePlatformScope(0);
    executionContext.executionScope = { ...executionContext.executionScope!, requestId: randomUUID(), step: nextTurnCount };
    activeRequestStartedAt = Date.now();
    activePlatformReceipt = {};
    if (executionContext.recordExecutionEvent) await recordExecution(executionContext, { phase: "request_start", model: params.model,
      contextHash: executionHash(state.messages), systemHash: executionHash(systemPrompt), toolsHash: executionHash(currentTools), messageCount: state.messages.length });
    const stream = streamMessage({
      platformRequestId: executionContext.executionScope.requestId,
      onPlatformReceipt: receipt => { activePlatformReceipt.current = receipt; },
      ...(actAfterThinkingLimit && canAdaptThinkingAfterLimit() ? { thinking: { type: "disabled" as const } } : {}),
      messages: [...state.messages],
      cwd: params.toolContext.cwd,
      model: params.model,
      system: systemPrompt,
      tools: currentTools && currentTools.length > 0 ? currentTools : undefined,
      signal: params.abortSignal,
      // Stage 27: silent 64K escalation override (undefined → default cap).
      ...(maxOutputTokensOverride !== undefined ? { maxTokens: maxOutputTokensOverride } : {}),
      querySource: params.querySource,
    });

    actAfterThinkingLimit = false;
    let assistantContent: ContentBlock[] = [];
    let discardedToolCalls = false;
    let stopReason = "";
    // Stage 27: capture a surfaced stream error so the outer scope can decide
    // on a recovery path (reactive compact) instead of failing inline.
    let streamError: { error: Error; category?: string } | undefined;

    while (true) {
      const { value, done } = await stream.next();
      if (done) {
        const streamResult = value;
        if (!streamResult) {
          yield { type: "turn_complete", reason: finish("model_error"), turnCount: nextTurnCount };
          return {
            state: { ...state, turnCount: nextTurnCount },
            usage: totalUsage,
            ...usageSnapshot(),
            reason: "model_error",
          };
        }

        lastCallUsage = { ...streamResult.usage };
        // The output is not covered by a history index until it is committed.
        lastCallUsageAnchorIndex = -1;
        lastCallSystemPromptTokens = systemPrompt ? estimateSystemPromptTokens(systemPrompt) : 0;
        lastCallToolDefinitionTokens = estimateToolDefinitionTokens(currentTools);
        totalUsage.input_tokens += streamResult.usage.input_tokens;
        totalUsage.output_tokens += streamResult.usage.output_tokens;
        totalUsage.cache_creation_input_tokens =
          (totalUsage.cache_creation_input_tokens ?? 0) + (streamResult.usage.cache_creation_input_tokens ?? 0);
        totalUsage.cache_read_input_tokens =
          (totalUsage.cache_read_input_tokens ?? 0) + (streamResult.usage.cache_read_input_tokens ?? 0);
        assistantContent = streamResult.assistantMessage.content as ContentBlock[];
        discardedToolCalls = streamResult.discardedToolCalls === true;
        stopReason = streamResult.stopReason;
        break;
      }

      switch (value.type) {
        case "text":
          yield value;
          break;
        case "thinking_start":
        case "thinking_delta":
        case "thinking_done":
        case "redacted_thinking":
          yield value;
          break;
        case "tool_use_start":
          yield value;
          break;
        case "retry":
          // The API layer is backing off before re-issuing the request.
          // Surface it so the UI can show the countdown; no content was
          // streamed yet, so nothing needs clearing.
          yield {
            type: "api_retry",
            attempt: value.attempt,
            maxRetries: value.maxRetries,
            delayMs: value.delayMs,
            message: value.errorMessage,
          };
          break;
        case "error":
          // Capture and break; the post-stream block decides whether to
          // recover (reactive compact) or surface the error.
          streamError = { error: value.error, category: value.category };
          break;
      }
      if (streamError) break;
    }

    const failure = streamError?.error;
    const platformError = failure instanceof PlatformServiceError ? failure : undefined;
    const apiError = failure?.cause instanceof APIError ? failure.cause : failure instanceof APIError ? failure : undefined;
    const streamProtocolError = failure?.cause instanceof DeepSeekStreamError ? failure.cause : undefined;
    const failureCode = platformError?.code ?? streamProtocolError?.code;
    const httpStatus = platformError?.status ?? apiError?.status;
    await recordExecution(executionContext, { phase: "request_end", model: params.model,
      status: params.abortSignal?.aborted ? "aborted" : streamError ? "error" : stopReason === "max_tokens" ? "output_limit" : "response_complete",
      billingStatus: activePlatformReceipt.current?.authoritative ? activePlatformReceipt.current.status : "unverified",
      ...(activePlatformReceipt.current ? { platformReceipt: activePlatformReceipt.current } : {}),
      durationMs: Date.now() - activeRequestStartedAt,
      ...(failure ? { requestError: {
        source: platformError ? "gateway" : apiError || streamProtocolError ? "provider" : "unknown",
        ...(failureCode && /^[A-Z][A-Z0-9_]{0,79}$/.test(failureCode) ? { code: failureCode } : {}),
        ...(typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599 ? { httpStatus } : {}),
      } } : { usage: { ...lastCallUsage } }) });
    activeRequestStartedAt = undefined;

    // ─── Stage 27: stream error handling (reactive compact) ──────────
    if (params.abortSignal?.aborted) continue;
    if (streamError) {
      // Prompt-too-long → summarize the history once and retry the turn.
      // Guarded by hasAttemptedReactiveCompact so we never loop on it.
      if (
        streamError.category === "prompt_too_long" &&
        !hasAttemptedReactiveCompact &&
        state.messages.length > 0
      ) {
        hasAttemptedReactiveCompact = true;
        try {
          const compactResult = await compactMessages(state.messages, undefined, {
            signal: params.abortSignal,
            systemPrompt,
            toolDefinitions: currentTools,
            model: params.model,
            contextWindow: activeContextWindow,
            force: true,
          });
          if (compactResult.didCompact) {
            state = {
              messages: [...compactResult.messages],
              turnCount: state.turnCount,
              aborted: false,
            };
            invalidateUsageAnchor();
            // Clear any partially-streamed text and reset token override.
            maxOutputTokensOverride = undefined;
            yield {
              type: "context_compacted",
              messages: [...state.messages],
              summary: compactResult.summary,
              trigger: "auto",
            };
            yield { type: "stream_restart", reason: "reactive_compact" };
            continue;
          }
        } catch {
          // Compaction itself failed — fall through and surface the original.
        }
      }

      if (params.abortSignal?.aborted) continue;
      yield { type: "error", error: streamError.error };
      yield { type: "turn_complete", reason: finish("model_error"), turnCount: nextTurnCount };
      return {
        state: { ...state, turnCount: nextTurnCount },
        usage: totalUsage,
        ...usageSnapshot(),
        reason: "model_error",
      };
    }

    // ─── Stage 27: max_output_tokens two-phase recovery ──────────────
    if (stopReason === "max_tokens") {
      expansionTool = undefined;
      // An explicit profile cap is already used on the first request. A cut-off tool
      // turn needs a smaller operation, even when a higher text budget is available.
      const thinkingOnly = !discardedToolCalls && Boolean(currentTools?.length) && assistantContent.length > 0 &&
        assistantContent.every(block => block.type === "thinking" && block.reasoningProvider === "deepseek");
      actAfterThinkingLimit = thinkingOnly && canAdaptThinkingAfterLimit();
      if (!actAfterThinkingLimit && !discardedToolCalls && maxOutputTokensOverride === undefined && maxOutputTokensRecoveryCount === 0) {
        const profile = await resolveProfile(params.model, params.toolContext.cwd).catch(() => undefined);
        if (profile && !profile.platformService && profile.maxTokens === undefined) {
          maxOutputTokensOverride = ESCALATED_MAX_TOKENS;
          yield { type: "stream_restart", reason: "max_tokens_escalation" };
          continue;
        }
      }

      if (discardedToolCalls) yield { type: "stream_restart", reason: "output_limit_continuation" };
      state = { ...state, turnCount: nextTurnCount };
      if (assistantContent.length) {
        const partial: MessageParam = { role: "assistant", content: assistantContent as any };
        state = { ...state, messages: [...state.messages, partial] };
        lastCallUsageAnchorIndex = state.messages.length - 1;
        yield { type: "assistant_message", message: partial };
      }
      yield { type: "turn_usage", turnUsage: { ...lastCallUsage }, cumulativeUsage: { ...totalUsage }, turnCount: nextTurnCount };
      if (maxOutputTokensRecoveryCount >= MAX_OUTPUT_TOKENS_RECOVERY_LIMIT) {
        yield { type: "error", error: new Error("模型连续达到单次输出上限，自动分段续作仍未完成。已保留成功执行的操作和工作稿。") };
        yield { type: "turn_complete", reason: finish("output_limit"), turnCount: nextTurnCount };
        return { state, usage: totalUsage, ...usageSnapshot(), reason: "output_limit" };
      }
      const recoveryMessage: MessageParam = {
        role: "user",
        content: thinkingOnly
          ? "Output token limit hit during reasoning before any action. Use the previous reasoning and confirmed results to take the next concrete step now. Keep the next tool arguments compact."
          : discardedToolCalls ? TRUNCATED_TOOL_RECOVERY_PROMPT : MAX_OUTPUT_TOKENS_RECOVERY_PROMPT,
      };
      state = { ...state, messages: [...state.messages, recoveryMessage] };
      yield { type: "tool_result_message", message: recoveryMessage };
      maxOutputTokensRecoveryCount++;
      maxOutputTokensOverride = undefined;
      continue;
    }

    // Reset the escalation override before a normal (non-truncated) turn so
    // the next turn starts from the default cap.
    maxOutputTokensOverride = undefined;

    const isDelivery = ["end_turn", "stop_sequence", "completed"].includes(stopReason);
    if (expansionTool) {
      const requested = assistantContent.filter(block => block.type === "tool_use");
      if (stopReason !== "tool_use" || requested.length !== 1 || requested[0]!.name !== expansionTool) {
        // The compact workflow did not apply. Discard its unexecuted proposal and let the normal
        // model continue with all authorized tools, without recording a premature final delivery.
        expansionTool = undefined;
        state = { ...state, turnCount: nextTurnCount };
        yield { type: "stream_restart", reason: "presentation_expansion_fallback" };
        yield { type: "turn_usage", turnUsage: { ...lastCallUsage }, cumulativeUsage: { ...totalUsage }, turnCount: nextTurnCount };
        continue;
      }
    }
    let automaticReview = false;
    if (isDelivery) {
      const text = extractLastAssistantText(assistantContent) ?? "";
      const verify = () => unverifiedPresentationLinks(text, params.toolContext.cwd, queryStartedAt, pendingPresentations, wrotePresentation, params.abortSignal);
      try {
        const missing = await verify();
        if (missing.length) {
          yield { type: "stream_restart", reason: "presentation_review" };
          automaticReview = true;
          state = { ...state, turnCount: nextTurnCount };
          if (!available.some(tool => tool.name === "ReviewPowerPoint")) throw new Error("当前工具范围无法执行 ReviewPowerPoint。");
          const calls: ToolUseBlock[] = [];
          for (const deck of missing) {
            const priorDefect = presentationDefects.get(JSON.stringify([deck.source, deck.version]));
            if (priorDefect) throw new Error(priorDefect);
            pendingPresentations.add(deck.source);
            calls.push({ type: "tool_use", name: "ReviewPowerPoint", id: randomUUID(), input: { source_path: deck.source, phase: "final" } });
          }
          // Withhold the proposed delivery while the normal permission, journal and tool pipeline runs.
          const reviewMessage: MessageParam = { role: "assistant", content: calls };
          state = { ...state, messages: [...state.messages, reviewMessage] };
          yield { type: "assistant_message", message: reviewMessage, executionScope: { ...executionContext.executionScope! } };
          for (const block of calls) yield { type: "tool_use_start", id: block.id, name: block.name };
          const results = yield* dispatchTools(calls);
          params.abortSignal?.throwIfAborted();
          let needsRepair = false;
          for (const [index, execution] of results.entries()) {
            if (!execution.result.isError) continue;
            const deck = missing[index]!;
            const detail = typeof execution.result.content === "string" ? execution.result.content : "请查看工具执行记录。";
            const issue = path.basename(deck.source) + "\n" + detail.slice(0, 2500);
            if (!execution.result.presentationNeedsRepair) throw new Error(issue);
            presentationDefects.set(JSON.stringify([deck.source, deck.version]), issue);
            needsRepair = true;
          }
          if (needsRepair) continue;
          const unverified = await verify();
          if (unverified.length) throw new Error("尚未取得当前文件版本的核查结果：" + unverified.map(deck => path.basename(deck.source)).join("、"));
        }
        params.abortSignal?.throwIfAborted();
      } catch (error) {
        const reason = params.abortSignal?.aborted ? "aborted" : "delivery_review_failed";
        state = { ...state, turnCount: nextTurnCount, aborted: reason === "aborted" };
        if (!automaticReview) yield { type: "stream_restart", reason: "presentation_review" };
        if (reason !== "aborted") yield { type: "error", error: new Error("PowerPoint 交付前全稿核查未通过，已保留工作稿。\n" + (error instanceof Error ? error.message : String(error))) };
        yield { type: "turn_complete", reason: finish(reason), turnCount: nextTurnCount };
        return { state, usage: totalUsage, ...usageSnapshot(), reason };
      }
    }

    const assistantMessage: MessageParam = {
      role: "assistant",
      content: assistantContent as any,
    };
    const messagesWithAssistant = [...state.messages, assistantMessage];
    state = {
      messages: messagesWithAssistant,
      turnCount: nextTurnCount,
      aborted: false,
    };
    // Synthetic review messages were never part of this model request's token count.
    if (!automaticReview) lastCallUsageAnchorIndex = state.messages.length - 1;
    yield { type: "assistant_message", message: assistantMessage, executionScope: { ...executionContext.executionScope! } };
    // Per-turn usage event — let downstream consumers (notably
    // runChildAgent → subAgentProgressStore) update live counters
    // without having to wait for the loop's final return value.
    yield {
      type: "turn_usage",
      turnUsage: { ...lastCallUsage },
      cumulativeUsage: { ...totalUsage },
      turnCount: state.turnCount,
    };

    if (stopReason !== "tool_use") {
      // ─── Stage 22: Stop hook ──────────────────────────────────────
      // Fire user-defined Stop hooks before the loop returns. A hook
      // can inject extra context that becomes a user message and
      // continues the loop ("not done yet — keep going"), or it can
      // just observe the final assistant message and emit telemetry.
      //
      // `stopHookFired` is the local equivalent of source's
      // `stop_hook_active` flag — once a Stop hook has caused us to
      // re-enter the loop, we skip the hook on the second pass so
      // misbehaving hooks can't trigger an infinite re-prompt cycle.
      //
      // Mirror: claude-code-source-code/src/utils/hooks.ts:executeStopHooks
      if (!stopHookFired) {
        const lastAssistantText = extractLastAssistantText(assistantContent);
        const stopOutcome = params.subagentInfo
          ? await runSubagentStopHooks({
              agentId: params.subagentInfo.agentId,
              agentType: params.subagentInfo.agentType,
              lastAssistantMessage: lastAssistantText,
              cwd: params.toolContext.cwd,
              signal: params.abortSignal,
            })
          : await runStopHooks({
              lastAssistantMessage: lastAssistantText,
              cwd: params.toolContext.cwd,
              signal: params.abortSignal,
            });

        const continuationText =
          stopOutcome.blockingError || stopOutcome.additionalContext;
        if (continuationText) {
          stopHookFired = true;
          const continuationMessage: MessageParam = {
            role: "user",
            content: `[stop-hook]\n${continuationText}`,
          };
          state = {
            messages: [...state.messages, continuationMessage],
            turnCount: state.turnCount,
            aborted: false,
          };
          yield { type: "tool_result_message", message: continuationMessage };
          continue;
        }
      }

      yield { type: "turn_complete", reason: finish("completed"), turnCount: state.turnCount };
      const deliveredText = isDelivery
        ? extractLastAssistantText(assistantContent) ?? "" : undefined;
      return { state, usage: totalUsage, ...usageSnapshot(), reason: "completed", ...(deliveredText !== undefined ? { deliveredText } : {}) };
    }

    const executed = yield* dispatchTools(assistantContent, params.getTools || params.tools || discovery ? new Set(currentTools.map(tool => tool.name)) : undefined);
    expansionTool = expansionTool === "InspectPowerPoint" && executed.length === 1 && !executed[0]!.result.isError &&
      hasInspectedSource(executed[0]!.result.content) ? "ComposePowerPoint" : undefined;
  }

  yield { type: "turn_complete", reason: finish("max_turns"), turnCount: state.turnCount };
  return {
    state,
    usage: totalUsage,
    ...usageSnapshot(),
    reason: "max_turns",
  };
  } finally {
    try {
      if (activeRequestStartedAt !== undefined) await recordExecution(executionContext, { phase: "request_end", model: params.model,
        status: params.abortSignal?.aborted ? "aborted" : "interrupted", durationMs: Date.now() - activeRequestStartedAt,
        billingStatus: activePlatformReceipt.current?.authoritative ? activePlatformReceipt.current.status : "unverified",
        ...(activePlatformReceipt.current ? { platformReceipt: activePlatformReceipt.current } : {}) });
      await recordExecution(executionContext, { phase: "turn_end", status: params.abortSignal?.aborted ? "aborted" : executionStatus,
        durationMs: Date.now() - queryStartedAt, usage: { ...totalUsage }, timings: currentTurnTimings() });
    } finally { await endComputerUseIndicatorSession(params.toolContext.sessionId); }
  }
}
