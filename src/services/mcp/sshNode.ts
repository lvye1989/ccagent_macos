import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { McpStdioServerConfig } from "../../types/mcp.js";

// The Web worker imports this before loading workspace settings and .env.
const exportedConfigFile = process.env.CCAGENT_SSH_NODE_MCP_CONFIG?.trim();
const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
const roamingAppData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");

function isLocalAbsolute(value: unknown): value is string {
  return typeof value === "string" && path.isAbsolute(value) && !/[\x00-\x1f]/.test(value)
    && (process.platform !== "win32" || /^[a-z]:[\\/]/i.test(value));
}

async function readExport(file: string): Promise<{ command: string; args: string[] }> {
  try {
    if (!isLocalAbsolute(file)) throw new Error();
    const info = await stat(file);
    if (!info.isFile() || info.size > 64 * 1024) throw new Error();
    const json = JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
    const { command, args, env, type } = json.mcpServers["ssh-node"];
    if ((type !== undefined && type !== "stdio") || !isLocalAbsolute(command) || !Array.isArray(args)
      || !env || Object.keys(env).length !== 1 || env.ELECTRON_RUN_AS_NODE !== "1") throw new Error();
    const [entry, dataFlag, dataDir, appFlag, appPath, packaged] = args;
    if (!isLocalAbsolute(dataDir) || !isLocalAbsolute(appPath) || entry !== path.join(appPath, "app", "mcp", "stdio.cjs")
      || dataFlag !== "--user-data-dir" || appFlag !== "--app-path"
      || !(args.length === 5 || (args.length === 6 && packaged === "--packaged"))) throw new Error();
    return { command, args };
  } catch {
    throw new Error("请将 CCAGENT_SSH_NODE_MCP_CONFIG 设为本机 SSH Node 导出的正式 MCP JSON 文件的绝对路径。");
  }
}

export async function buildSshNodeMcpConfig(): Promise<McpStdioServerConfig> {
  let launch: { command: string; args: string[] };
  if (exportedConfigFile) {
    launch = await readExport(exportedConfigFile);
  } else {
    if (process.platform !== "win32" || !isLocalAbsolute(localAppData) || !isLocalAbsolute(roamingAppData)) {
      throw new Error("请在运行 CCAGENT 的电脑安装 SSH Node，并使用 CCAGENT_SSH_NODE_MCP_CONFIG 指向客户端导出的 MCP JSON。");
    }
    const install = path.join(localAppData, "Programs", "SSH Node");
    const appPath = path.join(install, "resources", "app.asar");
    launch = {
      command: path.join(install, "SSH Node.exe"),
      args: [path.join(appPath, "app", "mcp", "stdio.cjs"), "--user-data-dir", path.join(roamingAppData, "SSH Node"), "--app-path", appPath, "--packaged"],
    };
  }

  const [entry, , dataDir, , appPath, packaged] = launch.args;
  const [runtime, data, app] = await Promise.all([
    stat(launch.command).catch(() => undefined),
    stat(dataDir!).catch(() => undefined),
    // The installed entry point is inside app.asar and only visible to Electron.
    stat(packaged ? appPath! : entry!).catch(() => undefined),
  ]);
  if (!runtime?.isFile() || !app?.isFile()) {
    throw new Error("找不到本机 SSH Node 程序。请安装 SSH Node，或通过 CCAGENT_SSH_NODE_MCP_CONFIG 指定本机导出的 MCP JSON。");
  }
  if (!data?.isDirectory()) throw new Error("请先打开 SSH Node，初始化要连接的本机工作空间。");

  return {
    type: "stdio", ...launch,
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      // Use the selected profile and its saved permissions when the adapter starts the broker.
      SSH_NODE_BOOTSTRAP_DIR: "", SSH_NODE_REVIEW: "", SSH_NODE_SET_CODEX_PERMISSION: "",
    },
  };
}
