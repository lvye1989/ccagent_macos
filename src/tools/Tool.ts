/**
 * Tool interface definition — The abstraction for all agent tools.
 *
 * Reference: claude-code-source-code/src/Tool.ts
 * The original has ~800 lines covering permissions, React rendering,
 * MCP, Zod schemas, concurrency safety, etc. We extract the core:
 *
 *   name + description + inputSchema + call() + isReadOnly() + isEnabled()
 *
 * The `call()` method returns a `ToolResult` that gets converted into
 * a `tool_result` content block and sent back to the API.
 */

import type Anthropic from "@anthropic-ai/sdk";
import type { ContentBlock } from "../types/message.js";
import type { ToolDiscoveryRequest, ToolDiscoveryResult } from "./toolDiscovery.js";
import type { ExecutionRecorder, ExecutionScope, UnresolvedToolExecution } from "../session/execution.js";

// ─── Interactive questions (AskUserQuestion) ───────────────────────

/** One selectable choice within a question. */
export interface UserQuestionOption {
  label: string;
  description?: string;
}

/** A single multiple-choice question to put to the user. */
export interface UserQuestion {
  /** Full question text, e.g. "Which date library should we use?". */
  question: string;
  /** Short chip/tag label, e.g. "Library". */
  header: string;
  /** 2–4 mutually-exclusive (or, if multiSelect, combinable) options. */
  options: UserQuestionOption[];
  /** Allow selecting more than one option. */
  multiSelect?: boolean;
  /** Label for the cancel/exit row in local settings menus. */
  cancelLabel?: string;
}

export interface UserQuestionRequest {
  questions: UserQuestion[];
}

export interface UserQuestionResponse {
  /**
   * Map of question text → the chosen option label(s). For multi-select
   * questions the labels are joined with ", ".
   */
  answers: Record<string, string>;
}

// ─── Tool Context ──────────────────────────────────────────────────

/** Runtime context passed to every tool invocation. */
export interface ToolContext {
  /** Conversation-scoped discovery; only exposes this agent's enabled tool pool. */
  discoverTools?: (request: ToolDiscoveryRequest) => ToolDiscoveryResult;
  /** Current working directory */
  cwd: string;
  /** Entrypoint-owned durable audit writer, inherited by child agents. */
  recordExecutionEvent?: ExecutionRecorder;
  /** Current turn/request identity, refreshed by the shared agent loop. */
  executionScope?: ExecutionScope;
  /** Durable replay fence; unresolved external effects require human review. */
  findUnresolvedExecutions?: (toolName: string, inputHash: string) => Promise<UnresolvedToolExecution[]>;
  /** Runtime-only closed tool scope. An empty scope enables no tools; never fall back to the global registry. */
  scopedTools?: readonly Tool[];
  /** Runtime-only constraint: a text-only official route must not use a personal vision key. */
  officialVisionOnly?: boolean;
  /** Entrypoint-owned application policy; never supplied or disabled by model input. */
  applicationProtection?: boolean;
  /** Verified main-conversation identity; a child must not substitute its own model. */
  conversationMainModel?: string;
  /** Abort signal for cancellation */
  abortSignal?: AbortSignal;
  /** Callback to switch permission mode at runtime (set by QueryEngine). */
  setPermissionMode?: (mode: string) => void;
  /** Callback to get the current permission mode. */
  getPermissionMode?: () => string;
  /** Callback to add session-level allow rules (for allowedPrompts on plan exit). */
  addSessionAllowRules?: (rules: string[]) => void;
  /**
   * Current session id. Used by session-scoped tools (e.g. TodoWrite) to
   * key their in-memory state — mirrors source code's
   * `agentId ?? getSessionId()` lookup pattern in `appState.todos[todoKey]`.
   */
  sessionId?: string;
  /** Root conversation receives nested background task completions. */
  notificationOwnerSessionId?: string;
  /** Web conversations must never consume legacy unowned notifications. */
  strictNotificationScope?: boolean;
  /** Temporary Web chat: suppress durable conversation memory. */
  temporaryChat?: boolean;
  /** Runtime-only delivery hook for verified native model exports; inherited by child agents. */
  onModelExport?: (filePath: string, projectDirectory: string) => Promise<void>;
  /** Runtime-owned, bounded progress updates; never a model-controlled callback. */
  onToolProgress?: (progress: { id: string; name: string; detail: string }) => void;
  /** Web conversation preference; undefined retains the CLI's global default. */
  agentTeamsAllowed?: boolean;
  sessionInstructions?: string;

  /**
   * Stage 26 — id of the active user turn. File-history snapshots bind to
   * this id; the agentic loop uses it to back up files before Edit/Write.
   * Set per-turn by the QueryEngine; tools themselves ignore it.
   */
  messageId?: string;

  /**
   * Stage 24 — interactive multiple-choice prompt. AskUserQuestion calls
   * this to surface questions to the user and await their selection. The
   * QueryEngine/UI wires it the same way as the permission prompt
   * (a promise resolved when the user answers). Resolves to `null` if the
   * user cancels or no interactive frontend is attached (headless). Tools
   * other than AskUserQuestion ignore it.
   */
  requestUserQuestion?: (
    request: UserQuestionRequest,
  ) => Promise<UserQuestionResponse | null>;

  // ─── Sub-agent spawning support (stage 19) ────────────────────────
  //
  // The Agent tool needs to give its sub-agent the same permission
  // infrastructure the parent loop has — settings file rules, session
  // allow/deny rules, and the prompt callback for ask-mode confirmations.
  // The QueryEngine populates these on the per-submit enriched context;
  // tools other than Agent ignore them. Typed as `unknown` to avoid a
  // circular type import with permissions.ts; agentTool casts at the
  // call site.

  /** Parent loop's loaded permission settings (PermissionSettings). */
  permissionSettings?: unknown;
  /** Parent loop's session-scoped allow/deny rules (PermissionRuleSet). */
  sessionPermissionRules?: unknown;
  /** Parent loop's permission-prompt callback. */
  onPermissionRequest?: unknown;
  /** Parent loop's active model name (sub-agents fall back to this). */
  defaultModel?: string;
  /**
   * Specialized Jev decision for a RhinoAction. The agentic loop supplies
   * this only after validating a fresh RhinoObserve snapshot; RhinoAction
   * treats it as an execution gate, never as executable model-authored data.
   */
  rhinoJevDecision?: unknown;
  /** Runtime-only Jev preflight for independent steps of a RhinoSequence. */
  preflightRhinoFastBatch?: (steps: Array<{ id: string; action: string; parameters: Record<string, unknown> }>, observationId: string) => Promise<{
    decisions: Record<string, unknown>; durationMs: number;
  }>;
  /** Runtime-only capability: every nested step still goes through the central gate and hooks. */
  runRhinoFastTool?: (name: "RhinoObserve" | "RhinoInspect" | "RhinoAction", input: Record<string, unknown>, preapproval?: {
    action: string; parameters: Record<string, unknown>; observationId: string; intent?: string; decision: unknown;
  }) => Promise<{
    result: ToolResult; rawResult?: ToolResult; jevDecision?: unknown; toolDispatched?: boolean;
  }>;
  /**
   * The model-assigned `tool_use` id for THIS specific invocation. Set
   * fresh per call by `runTools()` in agenticLoop.ts. AgentTool uses it
   * as the key for publishing live sub-agent progress to the UI store
   * so the parent's tool-call card can be matched to the right sub-agent.
   */
  toolUseId?: string;

  /**
   * Stage 21 — Agent Teams identity. Populated by AgentTool when this
   * sub-agent was launched as a named teammate. Tools that need to know
   * "am I running as a teammate, and if so what's my handle?" read this
   * (currently just SendMessage to fill the `from` field). The lead's
   * own tool calls leave this undefined.
   *
   * Typed at the call site (in SendMessage) rather than imported from
   * the team helpers module here, to avoid pulling teammate types into
   * Tool.ts's type-only surface area.
   */
  teammateIdentity?: {
    agentId: string;
    agentName: string;
    teamName: string;
  };
}

// ─── Tool Result ───────────────────────────────────────────────────

/** The return value of a tool's `call()` method. */
export interface ToolResult {
  /** The process/transport stopped after dispatch; external effects need verification. */
  executionOutcome?: "unknown";
  /**
   * Output sent back to the model. Usually a plain string, but tools that
   * produce multimodal output (e.g. `Read` on an image, MCP image results)
   * return an array of content blocks — text and/or image blocks — which is
   * forwarded verbatim into the `tool_result` block. The array form is what
   * lets the model actually *see* an image.
   */
  content: string | ContentBlock[];
  /** Whether this call produced an error. */
  isError?: boolean;
  /** The native slide review found blocking defects the model can edit. */
  presentationNeedsRepair?: true;
}

// ─── Tool Interface ────────────────────────────────────────────────

/**
 * The core tool abstraction. Every tool implements this interface.
 *
 * Generic parameters are intentionally omitted — we use `Record<string, unknown>`
 * for input to keep the interface simple and avoid Zod dependency at this stage.
 */
export const DEFAULT_MAX_RESULT_SIZE_CHARS = 100_000;

/**
 * How an enabled tool participates in the pre-execution decision pipeline.
 *
 * - local: no remote Jev decision is needed; deterministic policy still runs.
 * - generic_jev: use the shared Jev tool classifier when the active mode asks for it.
 * - specialized_jev: the tool has a purpose-built typed Jev gate and must not
 *   also pass through the generic classifier.
 * - permission_only: leave the decision to the central permission policy/user.
 */
export type ToolDecisionPolicy =
  | "local"
  | "generic_jev"
  | "specialized_jev"
  | "permission_only";

export interface Tool {
  /** Unique tool name, sent to the API and used for lookup. */
  readonly name: string;

  /** Human-readable description shown to the model. */
  readonly description: string;

  /**
   * JSON Schema describing the tool's input parameters.
   * This is sent directly to the Anthropic API as `input_schema`.
   */
  readonly inputSchema: Anthropic.Tool["input_schema"];

  /**
   * Optional explicit decision route. When omitted, read-only tools resolve to
   * `local` and mutating tools resolve to `generic_jev`.
   */
  readonly decisionPolicy?: ToolDecisionPolicy;

  /**
   * Maximum character count for the tool result content.
   * Results exceeding this limit will be truncated.
   * Defaults to DEFAULT_MAX_RESULT_SIZE_CHARS (100K).
   */
  readonly maxResultSizeChars?: number;

  /**
   * Execute the tool with the given input.
   * The model provides `input` as a parsed JSON object.
   */
  call(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;

  /** Whether this tool only reads data (no side effects). */
  isReadOnly(): boolean;

  /** Whether this tool is available in the current environment. */
  isEnabled(): boolean;

  /**
   * Whether this tool is safe to run concurrently with other instances of
   * itself or with other concurrency-safe tools. The agentic loop uses
   * this to partition a single assistant turn's tool_use blocks into
   * batches: consecutive concurrency-safe tools form one parallel batch
   * (run via `Promise.all`); anything else runs serially in its own
   * singleton batch. Mirrors source's `isConcurrencySafe(input)` flag in
   * claude-code-source-code/src/tools/AgentTool/AgentTool.tsx.
   *
   * Optional — defaults to `false` for safety. Tools that mutate the
   * filesystem (Write/Edit/Bash/MemoryWrite), the session (TodoWrite,
   * Skill), or interact with the user (ExitPlanMode) MUST stay false to
   * avoid interleaving writes or duplicate prompts. Read-only search /
   * inspection tools (Read/Grep/Glob) and the Agent tool itself (each
   * sub-agent runs in an isolated context) can opt in to true.
   */
  isConcurrencySafe?(input?: Record<string, unknown>): boolean;
}

/** Truncate tool result content to the specified max size. */
export function truncateToolResult(
  content: string | ContentBlock[],
  maxChars?: number,
): string | ContentBlock[] {
  const limit = maxChars ?? DEFAULT_MAX_RESULT_SIZE_CHARS;
  // Array content (multimodal results): only truncate text blocks; never
  // touch image blocks — slicing base64 would corrupt the image and the
  // byte budget for images is handled separately (size guard in the tool).
  if (Array.isArray(content)) {
    return content.map((block) =>
      block.type === "text"
        ? { ...block, text: truncateToolResult(block.text, maxChars) as string }
        : block,
    );
  }
  if (content.length <= limit) return content;
  const truncated = content.slice(0, limit);
  return `${truncated}\n\n[Output truncated: ${content.length} chars total, showing first ${limit}]`;
}

/**
 * Flatten a tool result's content to a plain string for UI summaries,
 * logging, persistence, and any consumer that only deals in text. Image
 * blocks collapse to a `[image]` marker.
 */
export function toolResultText(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "image") return "[image]";
      if (block.type === "audio") return "[audio]";
      return "";
    })
    .join("");
}

// ─── Helpers ───────────────────────────────────────────────────────

/** Convert a Tool to the Anthropic API `tools` parameter format. */
export function toolToApiParam(tool: Tool): Anthropic.Tool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  };
}
