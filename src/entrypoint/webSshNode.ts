import { buildMcpToolName } from "../services/mcp/mcpStringUtils.js";
import type { Tool } from "../tools/Tool.js";

export async function runSshNodeWebTest(workspace: string, tools: readonly Tool[]) {
  const toolCount = tools.length;
  const statusName = buildMcpToolName("app-ssh-node", "ssh_node_status");
  const status = tools.find(tool => tool.name === statusName);
  if (!status?.isReadOnly() || !status.isEnabled()) {
    return { ok: false, toolCount, message: "当前 MCP 连接未提供可用的 SSH Node 状态查询，请检查 SSH Node 版本后重新连接。" };
  }

  try {
    const result = await status.call({}, { cwd: workspace, abortSignal: AbortSignal.timeout(25_000) });
    if (result.isError || typeof result.content !== "string" || result.content.length > 128 * 1024) throw new Error();
    const { runtime, counts, error } = JSON.parse(result.content);
    const version: unknown = runtime?.version;
    const nodeCount: unknown = counts?.nodes;
    const connectedRemote: unknown = counts?.connectedRemote;
    if (error || typeof version !== "string" || !/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][\w.-]{1,32})?$/.test(version)
      || typeof nodeCount !== "number" || !Number.isSafeInteger(nodeCount) || nodeCount < 0
      || typeof connectedRemote !== "number" || !Number.isSafeInteger(connectedRemote) || connectedRemote < 0 || connectedRemote > nodeCount) throw new Error();
    return { ok: true, toolCount, version, nodeCount, connectedRemote, message: "已读取 SSH Node 本机工作空间状态。" };
  } catch {
    return { ok: false, toolCount, message: "MCP 已连接，但 SSH Node 本机服务未返回有效状态。请打开 SSH Node，确认工作空间后重试。" };
  }
}
