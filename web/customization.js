import { openAccountCenter } from './account-center.js';

const $ = (id) => document.getElementById(id);
function el(tag, cls = "", value = "") { const n = document.createElement(tag); n.className = cls; n.textContent = value; return n; }
function button(label, action, cls = "") { const n = el("button", cls, label); n.type = "button"; n.addEventListener("click", action); return n; }
function field(parent, label, id, value = "", options = {}) {
  const wrap = el("label", "editor-field", label);
  const input = el(options.rows ? "textarea" : options.choices ? "select" : "input");
  input.id = id; input.name = id;
  if (options.choices) for (const [v, text] of options.choices) { const option = el("option", "", text); option.value = v; input.append(option); }
  if (options.rows) input.rows = options.rows;
  else if (!options.choices) input.type = options.type || "text";
  if (options.type === "checkbox") input.checked = Boolean(value); else input.value = value ?? "";
  if (options.placeholder) input.placeholder = options.placeholder;
  if (options.required) input.required = true;
  if (options.disabled) input.disabled = true;
  if (options.type === "password") input.autocomplete = "new-password";
  wrap.append(input); parent.append(wrap); return input;
}
const scopeChoices = [["project", "当前项目"], ["user", "所有工作区"]];
const mailPowerLabels = [
  ["read", "读信", "列出邮件并读取邮件内容"],
  ["write", "写信", "创建并保存邮件草稿"],
  ["delete", "删信", "删除邮件"],
  ["search", "查信", "按条件搜索邮件"],
  ["send", "发送邮件", "向收件人发送邮件"],
];

export function createCustomizationUI({ api, toast, navigate, changed, getModel, getSessionId, getBusy, getWorkspace = () => "" }) {
  function addButton(afterId, id, label) { const b = button(label, () => {}, "plugin-add-button"); b.id = id; $(afterId).after(b); }
  addButton("agent-refresh", "agent-create", "＋ 创建 Agent");
  addButton("mcp-refresh", "mcp-add", "＋ 添加 MCP");
  addButton("skill-import", "skill-local-path", "加载技能目录");
  addButton("library-refresh", "library-rag", "外接 RAG 知识库");
  const homeTeamRow = el("div", "home-team-choice"); document.querySelector(".composer-context").after(homeTeamRow);
  for (const [id, parent] of [["home-team", homeTeamRow], ["thread-team", document.querySelector(".thread-context")]]) {
    const wrap = el("label", "context-team", "Agent Team"); const select = el("select"); select.id = id; select.setAttribute("aria-label", id === "home-team" ? "新对话 Agent Team" : "当前对话 Agent Team");
    const off = el("option", "", "不启用团队"); off.value = "off"; select.append(off); wrap.append(select); parent.append(wrap);
  }
  const initialSetting = new URLSearchParams(location.search).get("setting");
  let selectedSettings = ["general", "official", "models", "local", "execution", "import", "admin"].includes(initialSetting) ? initialSetting : "general", modalRequest = 0, modalBusy = false, teamsData = { teams: [], enabled: true };
  const pendingReads = new Map();
  const request = (resource, body) => {
    if (body !== undefined) {
      pendingReads.clear();
      return api(`/api/customize/${resource}`, { method: "POST", body: JSON.stringify(body) });
    }
    const key = JSON.stringify([getWorkspace(), resource]);
    if (!pendingReads.has(key)) {
      const pending = api(`/api/customize/${resource}`, {}).finally(() => { if (pendingReads.get(key) === pending) pendingReads.delete(key); });
      pendingReads.set(key, pending);
    }
    return pendingReads.get(key).then(value => structuredClone(value));
  };
  window.addEventListener('ccagent:account-changing', () => pendingReads.clear());
  const powerList = $("power-settings-list"), powerStatus = $("power-settings-status");
  let powerRequest = 0, powerSaving = false, powerLoaded = false;
  const powerControls = [];
  for (const [account, label] of [["qq", "QQ 邮箱"], ["163", "163 邮箱"]]) {
    const group = el("section", "power-settings-group");
    const heading = el("h2", "", label);
    heading.id = `power-account-${account}`;
    group.setAttribute("aria-labelledby", heading.id);
    group.append(heading);
    for (const [power, title, description] of mailPowerLabels) {
      const row = el("div", "power-settings-row");
      const copy = el("div"), detail = el("p", "", description);
      detail.id = `power-description-${account}-${power}`;
      copy.append(el("strong", "", title), detail);
      const toggle = button("关闭", () => void updatePowerSettings({
        account, power, enabled: toggle.getAttribute("aria-checked") !== "true",
      }), "power-settings-toggle");
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", `${label} · ${title}`);
      toggle.setAttribute("aria-describedby", detail.id);
      toggle.setAttribute("aria-checked", "false");
      toggle.disabled = true;
      powerControls.push({ account, power, toggle });
      row.append(copy, toggle);
      group.append(row);
    }
    powerList.append(group);
  }
  powerList.hidden = true;

  async function updatePowerSettings(change) {
    if (powerSaving) return;
    const revision = ++powerRequest;
    powerSaving = Boolean(change);
    if (!change) {
      powerLoaded = false;
      powerList.hidden = true;
    }
    const focused = powerControls.find(({ toggle }) => toggle === document.activeElement)?.toggle;
    powerStatus.textContent = change ? "正在保存权限…" : "正在读取权限…";
    for (const { toggle } of powerControls) toggle.disabled = true;
    try {
      const { mailPowers } = await request("power-settings", change);
      if (revision !== powerRequest) return;
      for (const { account, power, toggle } of powerControls) {
        const enabled = mailPowers[account][power] === true;
        toggle.setAttribute("aria-checked", String(enabled));
        toggle.textContent = enabled ? "开启" : "关闭";
      }
      powerLoaded = true;
      powerStatus.textContent = change ? "已保存，权限立即生效。" : "";
    } catch (error) {
      if (revision !== powerRequest) return;
      powerStatus.textContent = `${change ? "保存失败" : "读取失败"}：${error.message}`;
    } finally {
      if (revision === powerRequest) {
        powerSaving = false;
        powerList.hidden = !powerLoaded;
        for (const { toggle } of powerControls) toggle.disabled = !powerLoaded;
        if (focused && !focused.disabled && document.activeElement === document.body && !$("power-settings-view").classList.contains("hidden")) focused.focus();
      }
    }
  }
  window.addEventListener("ccagent:account-changing", () => {
    powerRequest++;
    powerSaving = powerLoaded = false;
    powerList.hidden = true;
    powerStatus.textContent = "";
    for (const { toggle } of powerControls) toggle.disabled = true;
  });
  const adminEntry = $("settings-admin-entry"), localAdminEntry = $("settings-local-admin-entry");
  let adminAccess = null, adminAccessRevision = 0;
  function canEditAccountConnection(access) {
    return ["admin.read", "roles.write", "settings.write"].every(permission => access?.permissions.includes(permission));
  }
  function clearAdminAccess() { adminAccessRevision++; adminAccess = null; adminEntry.hidden = true; localAdminEntry.hidden = true; }
  function applyAdminAccess(access, revision) {
    if (revision !== adminAccessRevision || !access?.user?.id || typeof access.origin !== 'string' || !Array.isArray(access.permissions) || !access.permissions.includes('admin.read')) return;
    adminAccess = access; adminEntry.hidden = false;
    localAdminEntry.hidden = !canEditAccountConnection(access);
  }
  async function refreshAdminAccess() {
    clearAdminAccess();
    const revision = adminAccessRevision;
    try {
      const access = await api('/api/account/access');
      applyAdminAccess(access, revision);
      if (revision === adminAccessRevision) return adminAccess;
    } catch { /* An unavailable or unauthenticated permission lookup never enables this entry. */ }
  }
  window.addEventListener('ccagent:account-changing', clearAdminAccess);
  window.addEventListener('pagehide', clearAdminAccess);
  adminEntry.addEventListener('click', () => {
    if (!adminAccess) { toast('当前账户没有管理员权限。'); return; }
    void openAccountCenter({ origin: adminAccess.origin, target: '/admin' }).catch(error => toast(error.message));
  });
  function renderAccountConnection(root, access) {
    if (!canEditAccountConnection(access)) {
      root.append(el("p", "editor-hint", "当前无法核验本机管理员设置权限。"));
      return;
    }
    const form = el("form", "settings-form");
    form.append(el("h2", "", "账户服务连接"), el("p", "editor-hint", "更改地址会停止本机正在运行的任务，并要求重新登录。"));
    const origin = field(form, "账户服务地址", "admin-account-origin", access.origin, { type: "url", required: true });
    origin.autocomplete = "url";
    const save = el("button", "settings-primary", "保存连接设置");
    save.type = "submit";
    const status = el("p", "editor-hint");
    status.setAttribute("role", "status");
    form.append(save, status);
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (save.disabled || adminAccess !== access) return;
      if (getBusy()) { status.textContent = "请先等待当前任务结束。"; return; }
      origin.disabled = save.disabled = true;
      status.textContent = "正在保存连接设置…";
      try {
        const result = await api("/api/account/setup", {
          method: "POST",
          body: JSON.stringify({ origin: origin.value.trim(), expectedOrigin: access.origin, expectedUserId: access.user.id }),
        });
        if (result.changed) {
          window.dispatchEvent(new window.Event("ccagent:account-changing"));
          window.location.replace("/login");
          return;
        }
        origin.value = result.origin;
        status.textContent = "账户服务地址无需更改。";
      } catch (error) {
        status.textContent = error.message;
        if (error.status === 403 && adminAccess === access) clearAdminAccess();
      } finally {
        if (adminAccess === access) origin.disabled = save.disabled = false;
      }
    });
    root.append(form);
  }
  function close() {
    if (!modalBusy) {
      modalRequest++;
      $("editor-body").querySelectorAll('input[type="password"]').forEach(input => { input.value = ""; });
      $("editor-overlay").classList.add("hidden");
    }
  }
  function openDialog(title, subtitle) {
    modalRequest++; modalBusy = false;
    $("editor-title").textContent = title; $("editor-subtitle").textContent = subtitle;
    $("editor-body").replaceChildren(); $("editor-actions").replaceChildren(); $("editor-error").textContent = "";
    $("editor-overlay").classList.remove("hidden");
    return $("editor-body");
  }
  async function action(fn, success, dismiss = false) {
    if (modalBusy) return;
    modalBusy = true;
    const generation = modalRequest;
    $("editor-error").textContent = "";
    $("editor-progress").textContent = "正在处理…";
    $("editor-overlay").setAttribute("aria-busy", "true");
    $("editor-actions").querySelectorAll("button").forEach((b) => b.disabled = true);
    try {
      await fn();
      if (generation !== modalRequest) return;
      if (success) toast(success);
      if (dismiss) $("editor-overlay").classList.add("hidden");
    } catch (error) { if (generation === modalRequest) $("editor-error").textContent = error.message; }
    finally {
      if (generation === modalRequest) {
        modalBusy = false; $("editor-progress").textContent = ""; $("editor-overlay").setAttribute("aria-busy", "false");
        $("editor-actions").querySelectorAll("button").forEach((b) => b.disabled = false);
      }
    }
  }
  function actions(saveLabel, save) { $("editor-actions").append(button("取消", close), button(saveLabel, () => action(save, "配置已保存", true), "primary")); }
  function requirements(body, kind, fill) {
    const box = el("div", "editor-generator");
    const input = field(box, "描述你的需求", "editor-requirements", "", { rows: 3, placeholder: kind === "mcp" ? "粘贴 MCP 配置、服务 URL，或描述需要接入的服务及安装命令" : "例如：负责检索资料、核对来源并撰写中文报告" });
    box.append(button(kind === "mcp" ? "解析并填写配置" : "生成可编辑配置", () => action(async () => {
      const result = await request("draft", { kind, request: input.value, model: getModel() });
      fill(result);
    }, "配置已生成，可继续编辑"), "editor-generate"));
    body.append(box);
  }

  async function agentEditor(agent) {
    const body = openDialog(agent ? `编辑 ${agent.name}` : "创建 Agent", "用自然语言描述需求，再编辑角色说明。保存后 CLI 和 Web 共用此 Agent。");
    let name, description, prompt, tools;
    if (!agent) requirements(body, "agent", (d) => { name.value = d.name || ""; description.value = d.description || ""; prompt.value = d.prompt || ""; tools.value = Array.isArray(d.tools) ? d.tools.join(",") : d.tools || ""; });
    const grid = el("div", "editor-grid"); body.append(grid);
    name = field(grid, "Agent 名称（英文标识）", "edit-agent-name", agent?.name, { disabled: Boolean(agent), placeholder: "researcher" });
    const scope = field(grid, "保存范围", "edit-agent-scope", agent?.source || "project", { choices: scopeChoices, disabled: Boolean(agent) });
    description = field(body, "使用场景", "edit-agent-description", agent?.description, { rows: 2 });
    prompt = field(body, "角色与工作要求", "edit-agent-prompt", agent?.prompt, { rows: 7 });
    const advanced = el("details", "editor-advanced"); advanced.append(el("summary", "", "高级选项")); body.append(advanced);
    tools = field(advanced, "工具（逗号分隔，留空继承）", "edit-agent-tools", agent?.tools?.join(",") || "", { placeholder: "Read,Glob,Grep,WebSearch,KnowledgeSearch" });
    const model = field(advanced, "模型配置 ID（留空继承对话模型）", "edit-agent-model", agent?.model || "");
    actions("保存 Agent", async () => {
      await request("agents", { name: name.value, scope: scope.value, description: description.value, prompt: prompt.value, tools: tools.value, model: model.value, edit: Boolean(agent) });
      await changed("agents");
    });
  }

  function mcpEditor() {
    const body = openDialog("添加 MCP", "输入服务信息，核对配置后点击添加。程序会保存并连接服务。");
    let name, config;
    requirements(body, "mcp", (d) => { name.value = d.name || ""; config.value = JSON.stringify(d.config, null, 2); });
    name = field(body, "服务名称", "edit-mcp-name", "", { placeholder: "my-mcp" });
    config = field(body, "MCP 配置（JSON）", "edit-mcp-config", "", { rows: 9, placeholder: '{"type":"http","url":"https://example.com/mcp"}' });
    const note = el("p", "editor-hint", "支持 stdio、Streamable HTTP 和 SSE。stdio 配置会启动 command 对应的本机程序；添加前请核对命令和参数。"); body.append(note);
    actions("添加并连接", async () => {
      let parsed; try { parsed = JSON.parse(config.value); } catch { throw new Error("MCP 配置需要有效的 JSON。"); }
      await request("mcp", { name: name.value, config: parsed }); await changed("mcp");
    });
  }

  function localSkillEditor() {
    const body = openDialog("加载本地技能", "导入完整技能目录，会保留 scripts、references 等附属文件。");
    const path = field(body, "本地技能目录或 SKILL.md 路径", "edit-skill-path", "", { placeholder: "C:\\path\\to\\my-skill" });
    const scope = field(body, "保存范围", "edit-skill-scope", "project", { choices: scopeChoices });
    body.append(el("p", "editor-hint", "导入后可在技能列表中启用或关闭。已有同名技能不会被覆盖。"));
    actions("导入完整技能", async () => { await request("local-skill", { path: path.value, scope: scope.value }); await changed("skills"); });
  }

  async function modelEditor(profile, preset) {
    const body = openDialog(profile ? `编辑 ${profile.id}` : preset === "ollama" ? "接入 Ollama" : "接入大模型", "保存后模型会出现在首页与对话的模型列表。密钥不会回显到浏览器。");
    const generation = modalRequest, workspace = getWorkspace();
    const initialOllama = profile?.provider === "ollama" || profile?.localModel === true || preset === "ollama";
    const provider = field(body, "接入方式", "edit-model-provider", initialOllama ? "ollama" : "custom", { choices: [["custom", "服务商 API / 自定义接口"], ["ollama", "Ollama 本地大模型"]] });
    const grid = el("div", "editor-grid"); body.append(grid);
    const id = field(grid, "配置名称", "edit-model-id", profile?.id || (initialOllama ? "ollama-local" : ""), { disabled: Boolean(profile), placeholder: "my-model" });
    const protocol = field(grid, "API 协议", "edit-model-protocol", profile?.protocol || "openai-chat", { choices: [["openai-chat", "OpenAI 兼容 Chat Completions"], ["openai-responses", "OpenAI 兼容 Responses"], ["anthropic", "Anthropic 兼容 Messages"], ["gemini", "Gemini"]] });
    const url = field(body, "API 地址", "edit-model-url", profile?.baseURL || (initialOllama ? "http://127.0.0.1:11434" : ""), { placeholder: "https://your-provider.example/v1" });
    const ollama = el("section", "editor-generator"); ollama.id = "edit-ollama-tools";
    const detect = button("检测已安装模型", () => { void discover(); }, "editor-generate"); detect.id = "edit-ollama-detect";
    const installed = field(ollama, "已安装的 Ollama 模型", "edit-ollama-models", "", { choices: [["", "检测后选择模型，也可在下方手动填写"]] });
    const discoveryStatus = el("p", "editor-hint"); discoveryStatus.id = "edit-ollama-status"; discoveryStatus.setAttribute("role", "status"); discoveryStatus.setAttribute("aria-live", "polite");
    const instructions = el("p", "editor-hint", "请先安装并启动 Ollama。若没有模型，可在终端运行 ollama pull qwen3:8b，再检测已安装模型。检测只读取模型列表，不会下载模型。");
    const download = el("a", "", "下载 Ollama"); download.href = "https://ollama.com/download/windows"; download.target = "_blank"; download.rel = "noopener noreferrer";
    const originHint = el("p", "editor-hint", "服务地址指运行 CCAGENT 后端的电脑；默认使用本机 11434 端口。Ollama 无需 API 密钥。请选择对话模型；Agent 调用工具还需模型支持工具调用，向量模型不能用于对话。");
    ollama.prepend(detect); ollama.append(discoveryStatus, instructions, download, originHint); body.append(ollama);
    const model = field(body, "模型名称", "edit-model-name", profile?.model, { placeholder: "服务商提供的模型名称" });
    const key = field(body, "API 密钥", "edit-model-key", "", { type: "password", placeholder: profile?.hasKey ? "已配置，留空保留原密钥" : "输入密钥；本地免密服务可留空" });
    let discoveryRevision = 0, discoveryBusy = false;
    const active = () => generation === modalRequest && workspace === getWorkspace() && body.isConnected && !$("editor-overlay").classList.contains("hidden");
    function resetDiscovery(message = "") {
      discoveryRevision++; discoveryBusy = false; detect.disabled = false; detect.textContent = "检测已安装模型";
      installed.replaceChildren(); const option = el("option", "", "检测后选择模型，也可在下方手动填写"); option.value = ""; installed.append(option); installed.disabled = true;
      discoveryStatus.textContent = message;
    }
    function syncProvider() {
      const local = provider.value === "ollama";
      ollama.hidden = !local; ollama.classList.toggle("hidden", !local); key.closest("label").hidden = local; key.closest("label").classList.toggle("hidden", local); key.disabled = local;
      protocol.disabled = local; if (local) protocol.value = "openai-chat";
      url.placeholder = local ? "http://127.0.0.1:11434" : "https://your-provider.example/v1";
      model.placeholder = local ? "例如 qwen3:8b，需与 Ollama 中的模型名一致" : "服务商提供的模型名称";
    }
    async function discover() {
      if (modalBusy || discoveryBusy || provider.value !== "ollama" || !active()) return;
      const address = url.value.trim(), revision = ++discoveryRevision;
      discoveryBusy = true; detect.disabled = true; detect.textContent = "正在检测…"; discoveryStatus.textContent = "正在读取 Ollama 已安装模型…";
      installed.disabled = true;
      const current = () => active() && revision === discoveryRevision && provider.value === "ollama" && url.value.trim() === address;
      try {
        const result = await request("ollama-models", { baseURL: address });
        if (!current()) return;
        installed.replaceChildren(); const off = el("option", "", "选择模型，或在下方手动填写"); off.value = ""; installed.append(off);
        const names = [...new Set((Array.isArray(result.models) ? result.models : []).map(item => item?.name).filter(name => typeof name === "string" && name.trim()))];
        for (const name of names) { const option = el("option", "", name); option.value = name; installed.append(option); }
        installed.disabled = !names.length;
        if (names.includes(model.value)) installed.value = model.value;
        if (typeof result.baseURL === "string" && result.baseURL) url.value = result.baseURL;
        discoveryStatus.textContent = names.length ? `找到 ${names.length} 个已安装模型${result.truncated ? "（列表已截断，可手动填写其他模型名）" : ""}。` : "Ollama 已连接，尚未安装模型。请先运行 ollama pull qwen3:8b，再重新检测。";
      } catch (error) {
        if (current()) discoveryStatus.textContent = `无法读取 Ollama 模型：${error.message} 请检查服务地址，并确认 Ollama 已安装且正在运行；也可手动填写模型名称后保存。`;
      } finally {
        if (active() && revision === discoveryRevision) { discoveryBusy = false; detect.disabled = false; detect.textContent = "检测已安装模型"; }
      }
    }
    provider.addEventListener("change", () => {
      key.value = ""; resetDiscovery();
      url.value = provider.value === "ollama" ? "http://127.0.0.1:11434" : "";
      model.value = "";
      if (provider.value === "ollama" && !id.value.trim()) id.value = "ollama-local";
      syncProvider();
    });
    url.addEventListener("input", () => resetDiscovery(provider.value === "ollama" ? "地址已更改，请重新检测模型。" : ""));
    installed.addEventListener("change", () => { if (installed.value) model.value = installed.value; });
    model.addEventListener("input", () => { installed.value = [...installed.options].some(option => option.value === model.value) ? model.value : ""; });
    resetDiscovery(); syncProvider();
    const advanced = el("details", "editor-advanced"); advanced.append(el("summary", "", "Token 限制")); body.append(advanced);
    const maxTokens = field(advanced, "最大输出 Token", "edit-model-max", profile?.maxTokens || "", { type: "number" });
    const contextWindow = field(advanced, "上下文窗口 Token", "edit-model-context", profile?.contextWindow || "", { type: "number" });
    const makeDefault = field(body, "设为新对话的默认模型", "edit-model-default", !profile, { type: "checkbox" });
    actions("保存模型", async () => {
      if (workspace !== getWorkspace()) throw new Error("工作区已切换，请关闭窗口并重新接入模型。");
      if (discoveryBusy) throw new Error("请等待本地模型检测完成，或修改地址后手动填写模型名称。");
      const local = provider.value === "ollama";
      await request("models", { id: id.value, provider: local ? "ollama" : "custom", protocol: local ? "openai-chat" : protocol.value, baseURL: url.value, model: model.value, apiKey: local ? "" : key.value, maxTokens: maxTokens.value, contextWindow: contextWindow.value, makeDefault: makeDefault.checked });
      key.value = ""; await changed("models"); await renderSettings();
    });
  }

  let settingsRevision = 0;
  window.addEventListener('ccagent:account-changing', () => {
    settingsRevision++;
    if (selectedSettings === "admin" || selectedSettings === "local") $("settings-content").replaceChildren();
    if (selectedSettings === "local") {
      modalBusy = false; close(); $("editor-body").replaceChildren();
    }
  });
  function openLocalServices() {
    selectedSettings = "local";
    return renderSettings();
  }
  function renderLocalServices(root, config, revision) {
    const workspace = getWorkspace();
    const form = el("form", "settings-form");
    const mode = el("h2", "local-mode-heading");
    form.append(mode);
    const files = config.envFiles;
    const selectedFile = field(form, "配置文件", "local-services-file", files.includes(config.envFile) ? config.envFile : files[0], {
      choices: files.length ? files.map(file => [file, file]) : [["", "尚未找到可用的 .env 文件"]],
    });
    selectedFile.closest("label").hidden = files.length <= 1;
    const filename = el("p", "editor-hint local-source-file", config.envFile || "尚未找到可用的 .env 文件");
    if (files.length <= 1) form.append(filename);
    form.append(el("p", "editor-hint", "切换后，已配置的功能优先使用本机 .env，其他功能继续使用云端服务。"));
    const save = el("button", "settings-primary", "切换至本地");
    save.type = "submit";
    const restore = button("恢复到官方服务", () => void apply(false), "settings-secondary");
    const refreshCatalog = button("同步账户模型目录", () => void preview(true), "settings-secondary");
    const toolbar = el("div", "local-source-actions");
    toolbar.append(save, restore);
    const status = el("p", "editor-hint");
    status.setAttribute("role", "status");
    form.append(toolbar, status);
    const advanced = el("details", "local-source-advanced");
    advanced.append(el("summary", "", "模型目录"), refreshCatalog);
    form.append(advanced);
    const services = el("section", "local-service-list");
    let saving = false, loading = false, previewVersion = 0, snapshot = config;
    function sync() {
      const usingSelectedFile = snapshot.enabled && snapshot.activeFile === selectedFile.value;
      mode.textContent = snapshot.enabled ? "本机 .env 优先，云端补充" : "当前使用默认模型来源";
      save.textContent = usingSelectedFile ? "已切换至本地" : "切换至本地";
      restore.hidden = !snapshot.enabled;
      refreshCatalog.disabled = restore.disabled = saving || loading;
      selectedFile.disabled = saving || !files.length;
      save.disabled = usingSelectedFile || saving || loading || snapshot.envFile !== selectedFile.value || !snapshot.localOverrides?.length;
    }
    function current() { return revision === settingsRevision && getWorkspace() === workspace; }
    function showDetails(result) {
      snapshot = result;
      renderLocalServiceDetails(services, result, item => {
        const active = () => current() && !loading && snapshot === result && selectedFile.value === result.envFile;
        if (!active()) return;
        localServiceEditor(item, result, active, async updated => {
          if (!active()) return;
          showDetails(updated);
          sync();
          if (updated.enabled) await changed("models");
        });
      });
    }
    async function preview(refreshModels = false) {
      if (!current() || saving) return;
      if (!selectedFile.value) { await renderSettings(); return; }
      const version = ++previewVersion;
      const envFile = selectedFile.value;
      loading = true;
      sync();
      status.textContent = refreshModels ? "正在同步账户模型目录…" : "正在读取所选文件…";
      try {
        const result = await request("local-services", { op: refreshModels ? "refresh-catalog" : "preview", envFile });
        if (!current() || version !== previewVersion) return;
        showDetails(result);
        status.textContent = refreshModels ? "已同步模型目录" : "";
      } catch (error) {
        if (current() && version === previewVersion) {
          snapshot = { ...snapshot, envFile: "" };
          status.textContent = error.message;
        }
      } finally { if (current() && version === previewVersion) { loading = false; sync(); } }
    }
    selectedFile.addEventListener("change", () => void preview());
    async function apply(enabled) {
      if (!current() || saving || loading || (enabled && save.disabled)) return;
      saving = true;
      sync();
      status.textContent = "正在切换模型来源…";
      try {
        const result = await request("local-services", enabled ? { enabled, envFile: selectedFile.value } : { enabled });
        if (!current()) return;
        selectedFile.value = result.envFile;
        filename.textContent = result.envFile;
        showDetails(result);
        await changed("models");
        if (!current()) return;
        status.textContent = enabled ? "" : "已恢复到官方服务";
      } catch (error) {
        if (current()) status.textContent = error.message;
      } finally { saving = false; sync(); }
    }
    form.addEventListener("submit", event => {
      event.preventDefault();
      void apply(true);
    });
    root.append(form, services);
    showDetails(config);
    sync();
    if (!config.localOverrides) status.textContent = "请重启本地服务以使用新版模型切换。";
  }
  function renderLocalServiceDetails(services, config, edit) {
    services.replaceChildren();
    services.append(el("h2", "", "配置预览"));
    const activeFile = config.enabled && config.envFile === config.activeFile;
    const searchNames = { tavily: "Tavily", bocha: "博查", bing: "Bing", api: "Anthropic", anthropic: "Anthropic" };
    for (const item of config.services) {
      const section = el("section", "local-service");
      const title = el("h3", "", item.label);
      const cloud = item.source === "official" || item.source === "fallback";
      const state = item.ready ? (cloud ? "云端" : activeFile ? "本机 .env" : "本机预览") : "待配置";
      title.append(el("small", "", state));
      section.append(title);
      if (item.ready) {
        const model = item.id === "search" && !cloud ? searchNames[item.model] || item.model : item.model;
        const protocol = ["main", "image"].includes(item.id) ? item.protocol : "";
        const settings = [...new Set([model, protocol].filter(Boolean))];
        if (settings.length) section.append(el("p", "", settings.join(" · ")));
        if (item.endpoint) section.append(el("p", "editor-hint", item.endpoint));
      } else if (item.id === "main" && item.detail) {
        section.append(el("p", "editor-hint", item.detail));
      }
      const options = config.modelOptions?.[item.id] || [];
      const canChooseOfficial = item.source === "official" && options.some(option => option.source === "catalog" && !option.disabled);
      if (canChooseOfficial || (config.writable && config.fields[item.id]?.length)) {
        const configure = button("配置", () => edit(item), "settings-secondary");
        configure.setAttribute("aria-label", `配置${item.label}`);
        section.append(configure);
      } else if (item.source === "official") {
        section.append(button("官方服务", () => { selectedSettings = "official"; void renderSettings(); }, "settings-secondary"));
      }
      services.append(section);
    }
  }
  function localModelChoice(parent, options, official, selectedId) {
    if (!options.length) return null;
    const providers = [...new Set(options.map(item => item.provider).filter(Boolean))];
    const supplier = field(parent, "供应商", "local-model-supplier", "", { choices: [["", "全部供应商"], ...providers.map(name => [name, name])] });
    const select = field(parent, official ? "官方图像路由" : "上游模型或服务", "local-model-option", "", { choices: [] });
    function fill() {
      select.replaceChildren();
      const manual = el("option", "", official ? "选择已开放的路由" : "手动填写模型或服务");
      manual.value = ""; select.append(manual);
      for (const [source, label] of [["catalog", "当前账户已开放"], ["preset", "内置预设"]]) {
        const group = el("optgroup"); group.label = label;
        for (const [index, item] of options.entries()) {
          if (item.source !== source || (supplier.value && item.provider !== supplier.value)) continue;
          const unavailable = Boolean(item.disabled) || (official && source !== "catalog");
          const detail = [...new Set([item.name, item.model, item.protocol].filter(Boolean))].join(" · ");
          const option = el("option", "", detail + (unavailable ? "（未开放）" : ""));
          option.value = String(index); option.disabled = unavailable; group.append(option);
        }
        if (group.children.length) select.append(group);
      }
      if (official) {
        const selected = options.findIndex(item => item.source === "catalog" && !item.disabled && item.id === selectedId && (!supplier.value || supplier.value === item.provider));
        select.value = selected >= 0 ? String(selected) : "";
      }
    }
    fill();
    supplier.addEventListener("change", () => { fill(); select.dispatchEvent(new Event("change")); });
    return { select, selected() { return select.value === "" ? null : options[Number(select.value)]; } };
  }
  function localServiceEditor(service, snapshot, current, saved) {
    const official = service.source === "official";
    const body = openDialog(service.label, official ? "选择当前账户已开放的图像路由。" : "从当前账户目录或预设带入模型，也可手动填写。已有密钥留空保留。");
    if (service.model) body.append(el("p", "editor-hint", `当前模型或服务：${service.model}`));
    const choice = localModelChoice(body, snapshot.modelOptions?.[service.id] || [], official, service.routeId);
    if (official) {
      actions("保存图像路由", async () => {
        const selected = choice?.selected();
        if (!current()) throw new Error("配置来源已切换，请重新打开。");
        if (!selected || selected.source !== "catalog" || selected.disabled) throw new Error("请选择当前账户已开放的图像路由。");
        await saved(await request("local-services", { op: "select-image-route", id: selected.id, envFile: snapshot.envFile }));
      });
      const save = $("editor-actions").lastElementChild;
      const valid = () => { const item = choice?.selected(); save.disabled = !item || item.source !== "catalog" || Boolean(item.disabled); };
      choice?.select.addEventListener("change", valid);
      valid();
      return;
    }
    const generation = modalRequest, entries = [];
    const legacyGroups = new Map();
    const providerNames = { DEEPSEEK: "DeepSeek", OPENAI: "OpenAI", ANTHROPIC: "Anthropic", GEMINI: "Gemini" };
    const optionLabels = { "openai-chat": "OpenAI 兼容 Chat Completions", "openai-responses": "OpenAI 兼容 Responses", anthropic: "Anthropic Messages", gemini: "Gemini", ollama: "Ollama 本地模型", tavily: "Tavily", bocha: "博查", bing: "Bing 网页搜索", api: "Anthropic 原生搜索" };
    if (service.id === "main") body.append(el("p", "editor-hint", "通用主模型配置优先。已有供应商配置可在下方展开修改。两项 token 上限对所选主模型生效。"));
    for (const spec of snapshot.fields[service.id]) {
      let container = body;
      const provider = spec.name.split("_")[0];
      if (service.id === "main" && providerNames[provider]) {
        if (!legacyGroups.has(provider)) {
          const group = el("details", "editor-advanced");
          group.append(el("summary", "", `沿用 ${providerNames[provider]} 环境变量`));
          legacyGroups.set(provider, group);
          body.append(group);
        }
        container = legacyGroups.get(provider);
      }
      const configured = snapshot.configuredVariables.includes(spec.name);
      const choices = spec.options && [["", configured ? "保留所选配置" : "使用默认值"], ...spec.options.map(value => [value, optionLabels[value] || value])];
      const input = field(container, spec.label, `local-field-${spec.name}`, "", { type: spec.type, choices, placeholder: configured ? "已配置，留空保留" : spec.placeholder || spec.name });
      if (spec.type === "number") { input.min = "1"; input.step = "1"; }
      const record = { input, name: spec.name, cleared: false };
      if (configured) {
        const clear = button("清除此项", () => {
          record.cleared = !record.cleared;
          input.disabled = record.cleared;
          clear.textContent = record.cleared ? "撤销清除" : "清除此项";
          clear.setAttribute("aria-pressed", String(record.cleared));
        }, "local-service-clear");
        clear.setAttribute("aria-label", `清除${spec.label}`); clear.setAttribute("aria-pressed", "false");
        container.append(clear);
        record.resetClear = () => { record.cleared = false; input.disabled = false; clear.textContent = "清除此项"; clear.setAttribute("aria-pressed", "false"); };
      }
      entries.push(record);
    }
    const endpointField = { main: "CCAGENT_MAIN_BASE_URL", image: "QWEN_BASE_URL", decision: "JEV_BASE_URL", voice: "DASHSCOPE_TTS_URL" }[service.id];
    const choiceHint = el("p", "editor-hint");
    if (choice) {
      body.append(choiceHint);
      choice.select.addEventListener("change", () => {
        const selected = choice.selected();
        for (const entry of entries) {
          entry.resetClear?.();
          entry.input.value = entry.input.type === "password" ? "" : selected?.values?.[entry.name] ?? "";
          if (entry.input.value) { const group = entry.input.closest("details"); if (group) group.open = true; }
        }
        const hints = [];
        if (selected?.requiresEndpoint) hints.push("请填写该供应商提供的 API 地址和对应的 Key。");
        if (selected && service.id === "main" && ["CCAGENT_MAIN_MAX_TOKENS", "CCAGENT_MAIN_CONTEXT_WINDOW"].some(name => snapshot.configuredVariables.includes(name) && !selected.values?.[name])) {
          hints.push("如果要使用新模型的默认额度，请清除之前保存的 token 上限。");
        }
        choiceHint.textContent = hints.join(" ");
      });
    }
    actions("保存功能配置", async () => {
      if (!current() || generation !== modalRequest) throw new Error("配置来源已切换，请重新打开。");
      const values = {};
      for (const { input, name, cleared } of entries) {
        if (cleared) values[name] = null;
        else if (input.value.trim()) values[name] = input.value.trim();
      }
      if (choice?.selected()?.requiresEndpoint && endpointField && !values[endpointField]) throw new Error("请填写所选供应商的 API 地址。");
      if (!Object.keys(values).length) throw new Error("请先填写需要修改的字段。");
      const updated = await request("local-services", { op: "configure", envFile: snapshot.envFile, values });
      entries.forEach(({ input }) => { if (input.type === "password") input.value = ""; });
      await saved(updated);
    });
  }
  function renderSettings() {
    return renderSettingsContent(++settingsRevision, selectedSettings);
  }
  async function renderSettingsContent(revision, selectedSettings) {
    const url = new URL(location.href); url.searchParams.set("setting", selectedSettings); history.replaceState({}, "", url);
    const root = $("settings-content"); root.replaceChildren(el("p", "editor-hint", "正在读取设置…"));
    try {
      clearAdminAccess();
      const accessRevision = adminAccessRevision;
      if (selectedSettings !== "official" && selectedSettings !== "admin") void refreshAdminAccess();
      const [data, service, models, isolation, access, localServices] = await Promise.all([
        ["general", "execution", "models"].includes(selectedSettings) ? request("settings") : undefined,
        selectedSettings === "official" ? request("official-services") : undefined,
        selectedSettings === "models" ? request("models") : undefined,
        selectedSettings === "execution" ? request("shell-isolation").catch(() => null) : undefined,
        selectedSettings === "admin" ? refreshAdminAccess() : undefined,
        selectedSettings === "local" ? request("local-services") : undefined,
      ]);
      if (revision !== settingsRevision) return;
      root.replaceChildren();
      const head = el("header", "settings-head");
      if (selectedSettings !== "local") head.append(el("div", "page-eyebrow", "PREFERENCES"));
      head.append(el("h1", "", selectedSettings === "admin" ? "本机管理员设置" : selectedSettings === "import" ? "导入原有数据" : selectedSettings === "official" ? "CCAGENT 官方服务" : selectedSettings === "local" ? "本机环境配置" : selectedSettings === "models" ? "模型接入" : selectedSettings === "execution" ? "权限与执行" : "通用设置"));
      root.append(head);
      $("settings-nav").querySelectorAll("[data-setting]").forEach((b) => b.classList.toggle("selected", b.dataset.setting === selectedSettings));
      if (selectedSettings === "admin") { renderAccountConnection(root, access); return; }
      if (selectedSettings === "local") { renderLocalServices(root, localServices, revision); return; }
      if (selectedSettings === "import") { await renderLegacyImport(root, () => revision === settingsRevision); return; }
      if (selectedSettings === "official") {
        applyAdminAccess(service, accessRevision);
        const form = el("form", "settings-form");
        const money = value => { try { const amount = BigInt(value), absolute = amount < 0n ? -amount : amount; return `${amount < 0n ? '-' : ''}${absolute / 1000000n}.${(absolute % 1000000n).toString().padStart(6, "0").replace(/0+$/, '').padEnd(2, '0')}`; } catch { return "—"; } };
        if (service.wallet) form.append(el("p", "editor-hint", `余额 ¥${money(service.wallet.available ?? service.wallet.balance)} · 冻结 ¥${money(service.wallet.frozen)}`));
        const links = el("div", "settings-row-actions");
        for (const [label, route] of [["余额与充值", "/account/billing"], ["创建管理平台APIkey", "/account/keys"]]) {
          const link = el("a", "settings-secondary", label); link.href = new URL(route, service.origin).href; link.target = "_blank"; link.rel = "noopener noreferrer"; links.append(link);
          const open = event => {
            if (event.type === 'auxclick' && event.button !== 1) return;
            event.preventDefault();
            void openAccountCenter({ origin: service.origin, target: route }).catch(error => toast(error.message));
          };
          link.addEventListener('click', open); link.addEventListener('auxclick', open);
        }
        form.append(links);
        if (!service.configured) form.append(el("p", "editor-hint", "首次连接会创建应用专用 API Key。"));
        const keyOptions = el("details", "editor-advanced");
        keyOptions.append(el("summary", "", "使用已有 API Key"));
        const key = field(keyOptions, "平台 API Key", "official-api-key", "", { type: "password", placeholder: service.configured ? "已连接，留空保留" : "粘贴已有的平台 API Key" });
        form.append(keyOptions);
        const mainRoutes = service.routes.filter(route => route.service === "chat");
        const mainModel = field(form, "主模型", "official-role-main", service.roles.main || "", {
          choices: [["", "未选择"], ...mainRoutes.map(route => [route.id, `${route.name} · ${route.protocol}`])],
        });
        mainModel.disabled = !service.configured || !mainRoutes.length;
        if (service.configured && !mainRoutes.length) form.append(el("p", "editor-hint", "暂无已开放且价格配置完整的主模型，请联系管理员。"));
        const auxiliary = field(form, "读图、决策、搜索、语音和图像生成使用所选官方服务", "official-auxiliary", service.auxiliaryEnabled, { type: "checkbox" });
        const makeDefault = field(form, "将所选官方主模型设为新对话的默认模型", "official-default", false, { type: "checkbox" });
        auxiliary.disabled = makeDefault.disabled = !service.configured;
        const save = el("button", "settings-primary", service.configured ? "保存选择并刷新目录" : "连接官方服务"); save.type = "submit"; form.append(save);
        form.addEventListener("submit", async event => {
          event.preventDefault(); save.disabled = true;
          try {
            const roles = mainModel.value ? { main: mainModel.value } : {};
            await request("official-services", { automaticAuxiliary: true, ...(!service.configured && !key.value.trim() ? { op: "connect" } : { apiKey: key.value }), ...(service.configured ? { roles, auxiliaryEnabled: auxiliary.checked, makeDefault: makeDefault.checked,
              fallbackEnabled: false, catalogRevision: service.catalogRevision } : { fallbackEnabled: false }) });
            key.value = ""; await changed("models"); await renderSettings(); toast("官方服务配置已保存");
          } catch (error) { toast(error.message); } finally { save.disabled = false; }
        });
        if (service.configured) form.append(button("刷新服务目录", async () => { await request("official-services", { automaticAuxiliary: true, fallbackEnabled: false }); await changed("models"); await renderSettings(); toast("服务目录已刷新，辅助服务按后台配置自动更新"); }, "settings-secondary"));
        root.append(form);
        const pricing = el("div"); pricing.id = "official-main-pricing"; root.append(pricing);
        function renderMainPricing() {
          pricing.replaceChildren();
          const route = mainRoutes.find(item => item.id === mainModel.value);
          if (!route) {
            if (mainRoutes.length) pricing.append(el("p", "editor-hint", "选择主模型后查看价格。"));
            return;
          }
          const row = el("article", "settings-row"), copy = el("div");
          copy.append(el("strong", "", route.name), el("p", "", `${route.id} · 价格 v${route.pricing.version}`));
          const labels = { input_tokens: "输入 Token", cached_input_tokens: "缓存输入 Token", output_tokens: "输出 Token", audio_input_tokens: "音频输入 Token", audio_output_tokens: "音频输出 Token", input_characters: "输入字符", requests: "次请求", output_images: "输出图片（张）", output_images_1k: "1K 输出图片（张）", output_images_2k: "2K 输出图片（张）", output_images_4k: "4K 输出图片（张）", search_credits: "搜索 credit" };
          const policy = route.pricing.definition.tariff;
          if (policy.kind === "qwen-input-tiers") copy.append(el("p", "editor-hint", `按整次输入总量（含缓存）选择档位；默认${policy.defaultThinking ? "开启" : "关闭"}思考；预算计入最大思考长度 ${policy.maxThinkingTokens} Token。`));
          for (const rate of route.pricing.definition.rates || []) {
            if (Array.isArray(rate.tiers)) for (const [index, tier] of rate.tiers.entries()) copy.append(el("p", "editor-hint", `输入 ${index ? rate.tiers[index - 1].upToInputTokens : 0} < Token ≤ ${tier.upToInputTokens}，每 ${rate.unitQuantity} ${labels[rate.metric] || rate.metric}：${route.pricing.currency} ${tier.price}${tier.thinkingPrice !== undefined ? `（思考 ${tier.thinkingPrice}）` : ""}`));
            else copy.append(el("p", "editor-hint", `每 ${rate.unitQuantity} ${labels[rate.metric] || rate.metric}：${route.pricing.currency} ${rate.price}${rate.offPeakPrice !== undefined ? `（低峰 ${rate.offPeakPrice}）` : ""}`));
          }
          copy.append(el("p", "editor-hint", `收费倍率 1.3${route.pricing.currency === "USD" ? ` · 结算汇率 ${route.pricing.usdCny} 元/美元` : ""}；最终按实际用量结算并释放未使用的冻结额度。`));
          const source = el("a", "settings-secondary", "供应商公开价格"); source.href = route.pricing.sourceUrl; source.target = "_blank"; source.rel = "noopener noreferrer"; copy.append(source);
          row.append(copy); pricing.append(row);
        }
        mainModel.addEventListener("change", renderMainPricing);
        renderMainPricing();
        return;
      }
      if (selectedSettings === "models") {
        head.append(el("p", "editor-hint", "所有已配置模型与 CLI 共享。"), button("＋ 接入大模型", () => modelEditor(), "settings-primary"), button("接入 Ollama", () => modelEditor(undefined, "ollama"), "settings-secondary"));
        if (!models.models.length) root.append(el("p", "settings-empty", "还没有模型，点击接入大模型开始。"));
        for (const item of models.models) {
          const row = el("article", "settings-row");
          const local = item.provider === "ollama" || item.localModel === true;
          const copy = el("div"); copy.append(el("strong", "", item.id + (item.id === data.defaultModel ? " · 默认" : "")), el("p", "", `${item.model} · ${local ? "Ollama 本地模型" : item.protocol}`), el("small", "", `${item.baseURL || "协议默认地址"} · ${local ? "本地服务，无需密钥" : item.hasKey ? "密钥已配置" : "未配置密钥"}`));
          const controls = el("div", "settings-row-actions");
          if (item.setupRequired) copy.append(el("p", "editor-hint", "从旧数据导入，需补全地址或凭据后保存启用。"));
          controls.append(item.managedByEnvironment ? button("本机 .env 设置", openLocalServices) : item.managedByPlatform ? button("官方服务设置", () => { selectedSettings = "official"; void renderSettings(); }) : button("编辑", () => modelEditor(item)));
          if (!item.setupRequired && item.mainModelSelectable !== false) controls.append(button("测试连接", async (event) => {
            const b = event.currentTarget; b.disabled = true; b.textContent = "测试中…";
            try { const result = await request("model-test", { id: item.id }); toast(`连接成功：${result.reply}`); }
            catch (error) { toast(error.message); }
            finally { b.disabled = false; b.textContent = "测试连接"; }
          }));
          row.append(copy, controls); root.append(row);
        }
        return;
      }
      const form = el("form", "settings-form"); const settings = data.settings;
      let language, thinking, effort, retention, motion, mode, directories;
      if (selectedSettings === "general") {
        language = field(form, "回答语言", "settings-language", settings.language || "中文");
        retention = field(form, "聊天记录保留天数（0 关闭持久化）", "settings-retention", settings.cleanupPeriodDays ?? 30, { type: "number" });
        motion = field(form, "减少动态效果", "settings-motion", settings.prefersReducedMotion ?? false, { type: "checkbox" });
      } else {
        const isolationLabels = { ready: "可用", disabled: "未启用，命令在本机运行", blocked: "已阻止执行", invalid: "配置有误，已阻止执行" };
        form.append(el("strong", "", "Shell 进程隔离"),
          el("p", "editor-hint", isolationLabels[isolation?.state] || "暂时无法查询"));
        if (isolation?.backend === "docker" && isolation.enabled) form.append(el("p", "editor-hint",
          "Bash 与 PowerShell 在 Linux 容器中运行。项目目录只读，输出保存到 output/sandbox，容器无法联网。"));
        if (isolation?.state === "blocked" || isolation?.state === "invalid") form.append(el("p", "editor-hint", isolation.message));
        mode = field(form, "新对话的默认权限", "settings-mode", settings.mode || "default", { choices: [["default", "默认：工具执行按规则确认"], ["plan", "计划：先分析并制定方案"], ["auto", "自动：使用现有自动审批"], ["full", "完全访问权益"]] });
        thinking = field(form, "启用模型思考", "settings-thinking", settings.alwaysThinkingEnabled ?? false, { type: "checkbox" });
        effort = field(form, "思考强度", "settings-effort", settings.effortLevel || "high", { choices: [["low", "低"], ["medium", "中"], ["high", "高"], ["max", "最高"]] });
        form.append(el("p", "editor-hint", "权限默认值用于新对话；现有对话可在输入框旁单独修改。模型对思考参数的支持取决于服务商。"));
        directories = field(form, "额外授权的文件目录", "settings-directories", (settings.additionalDirectories || []).join("\n"), { rows: 4, placeholder: "例如 C:\\Users\\你的用户名\\Desktop\\交付文件\n每行一个完整目录路径" });
        form.append(button("选择文件夹并加入", async () => {
          try {
            const result = await api("/api/workspaces/pick", { method: "POST", body: JSON.stringify({ initialPath: getWorkspace() }) });
            if (result.path) directories.value = [...new Set([...directories.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean), result.path])].join("\n");
          } catch (error) { toast(error.message); }
        }, "settings-secondary"));
        form.append(el("p", "editor-hint", "授权后，文件工具可在这些目录中读写，并将生成文件直接存入指定路径；保存后立即生效。可填写尚未创建的子目录。清空并保存可取消此处的授权。"));
        if (data.approvedDirectories?.length) form.append(el("p", "editor-hint", "当前生效的额外目录：" + data.approvedDirectories.join("；")));
      }
      const save = el("button", "settings-primary", "保存设置"); save.type = "submit"; form.append(save);
      form.addEventListener("submit", async (event) => {
        event.preventDefault(); save.disabled = true;
        try {
          await request("settings", selectedSettings === "general" ? { language: language.value, cleanupPeriodDays: Number(retention.value), prefersReducedMotion: motion.checked } : { mode: mode.value, alwaysThinkingEnabled: thinking.checked, effortLevel: effort.value, additionalDirectories: directories.value.split(/\r?\n/).map(value => value.trim()).filter(Boolean) });
          await changed("settings"); toast("设置已保存");
        } catch (error) { toast(error.message); } finally { save.disabled = false; }
      });
      root.append(form, el("p", "settings-path", `用户配置：${data.settingsPath}`));
    } catch (error) { if (revision === settingsRevision) root.replaceChildren(el("p", "editor-error", error.message)); }
  }

  async function renderLegacyImport(root, current = () => true) {
    const defaults = await request("legacy-source"), labels = { configuration: "偏好、模型、MCP 与 RAG 配置", history: "会话、记忆、任务与文件历史", extensions: "Agent、Skill、命令与 Rhino 定义", credentials: "个人供应商凭据与 Google / MCP 授权" };
    if (!current()) return;
    const form = el("form", "settings-form"), review = el("div", "settings-form"), status = el("p", "editor-hint"); status.setAttribute("role", "status");
    form.append(el("p", "editor-hint", "先扫描来源并核对类别，再复制到当前账户。原文件保留，当前同名文件与配置优先。工作区中的项目文件继续保存在原位置。"));
    const source = field(form, "原 CCAGENT 数据目录", "import-source", defaults.source);
    const scan = el("button", "settings-primary", "扫描并预览"); scan.type = "submit"; form.append(scan); root.append(form, review, status);
    form.addEventListener("submit", async event => {
      event.preventDefault(); scan.disabled = true; status.textContent = "正在扫描文件目录…"; review.replaceChildren();
      try {
        const preview = await request("legacy-preview", { source: source.value });
        status.textContent = "预览已生成，请核对来源与当前账户。";
        review.append(el("p", "settings-path", `来源：${preview.source}`), el("p", "settings-path", `目标：${preview.destination}`));
        const choices = {}, environment = [];
        for (const item of preview.categories) {
          choices[item.id] = field(review, `${labels[item.id]} · ${item.files} 个文件 · ${(item.bytes / 1048576).toFixed(2)} MiB`, "import-" + item.id, item.id !== "credentials" && item.files > 0 && !(item.id === "configuration" && preview.configurationError), { type: "checkbox" });
          choices[item.id].disabled = !item.files || (item.id === "configuration" && preview.configurationError);
        }
        if (preview.configurationError) review.append(el("p", "editor-hint", "来源 settings.json 需修复；仍可选择其他类别。"));
        if (preview.canonicalEnvironmentMissing) review.append(el("p", "editor-hint", "来源指定的凭据文件缺失或不可用，依赖它的模型会保持待补全；不会改用其他文件中的旧 Key。"));
        if (preview.environmentFiles.length) {
          review.append(el("p", "editor-hint", "选择凭据类别后会读取原目录中的环境文件。引用的外部文件须逐项勾选，值不会显示在预览中。"));
          for (const file of preview.environmentFiles) {
            if (file.external) environment.push([file.id, field(review, file.path, "import-env-" + file.id, false, { type: "checkbox" })]);
            else review.append(el("p", "settings-path", file.path));
          }
        }
        review.append(el("p", "editor-hint", `跳过 ${preview.skippedLinks} 个链接、${preview.skippedCaches} 个缓存目录。来源中的 ${preview.executionFields} 项执行权限/脚本设置保留在原处，导入后需复核；定时任务暂停，新扩展关闭。`));
        const enableHistory = preview.historyDisabled ? field(review, "开启 30 天会话保存，以保留导入的历史", "import-enable-history", false, { type: "checkbox" }) : null;
        const owned = field(review, "确认这些原有数据属于当前登录账户", "import-owned", false, { type: "checkbox" });
        const apply = el("button", "settings-primary", "复制到当前账户"); apply.type = "button"; apply.disabled = true; review.append(apply);
        const eligible = () => { apply.disabled = !owned.checked || !Object.values(choices).some(input => input.checked); };
        owned.addEventListener("change", eligible); Object.values(choices).forEach(input => input.addEventListener("change", eligible));
        apply.addEventListener("click", async () => {
          if (getBusy()) { status.textContent = "请先等待当前任务结束。"; return; }
          apply.disabled = true; scan.disabled = true; status.textContent = "正在复制并保存到当前账户，请保持应用开启…";
          try {
            const report = await request("legacy-import", { id: preview.id, confirmOwned: owned.checked, categories: Object.entries(choices).filter(([, input]) => input.checked).map(([id]) => id), environmentFiles: environment.filter(([, input]) => input.checked).map(([id]) => id), enableHistory: Boolean(enableHistory?.checked) });
            status.textContent = `${report.state === "complete" ? "导入完成" : "导入尚未全部完成"}：复制 ${report.copied} 个文件/记录，新增 ${report.settingsAdded} 项配置，保留 ${report.conflicts} 项同名内容；${report.missingCredentials} 项凭据待补全。${report.restartRequired ? "请重新打开应用以完整加载配置和授权。" : "可刷新会话列表查看。"}`;
            review.replaceChildren(); await changed("models"); await changed("settings"); await changed("history");
          } catch (error) { status.textContent = error.message; eligible(); }
          finally { scan.disabled = false; }
        });
      } catch (error) { status.textContent = error.message; }
      finally { scan.disabled = false; }
    });
  }

  async function refreshTeams() {
    teamsData = await request("teams");
    for (const id of ["home-team", "thread-team"]) {
      const select = $(id); const selected = select.value || "off";
      select.replaceChildren();
      const choices = [["off", "不启用团队"], ...(teamsData.enabled ? [["auto", "根据任务自动组队"], ...teamsData.teams.filter((t) => t.enabled).map((t) => [t.id, t.name])] : [])];
      for (const [value, label] of choices) { const option = el("option", "", label); option.value = value; select.append(option); }
      if (!choices.some(([v]) => v === selected) && selected !== "off" && id === "thread-team") { const option = el("option", "", "原团队已关闭"); option.value = selected; option.disabled = true; select.append(option); }
      select.value = choices.some(([v]) => v === selected) || id === "thread-team" ? selected : "off";
    }
    if ($("teams-view").classList.contains("hidden")) return;
    $("teams-status").textContent = teamsData.enabled ? "Agent Teams 已启用" : "Agent Teams 已关闭";
    $("teams-global").textContent = teamsData.enabled ? "关闭 Agent Teams" : "启用 Agent Teams";
    const list = $("teams-list"); list.replaceChildren();
    if (teamsData.activeTeam) list.append(el("p", "editor-hint", `当前运行团队：${teamsData.activeTeam}`));
    if (!teamsData.teams.length) list.append(el("p", "settings-empty", "创建角色团队，或在首页选择“根据任务自动组队”。"));
    for (const team of teamsData.teams) {
      const row = el("article", "team-card");
      row.append(el("h2", "", team.name), el("p", "", team.description));
      const tags = el("div", "team-roles"); for (const role of team.roles) tags.append(el("span", "", role.name)); row.append(tags);
      const footer = el("div", "settings-row-actions"); footer.append(el("span", "editor-hint", team.enabled ? "已启用" : "已关闭"), button("编辑角色", () => teamEditor(team)), button(team.enabled ? "关闭" : "启用", async () => {
        try { await request("teams", { op: "state", id: team.id, enabled: !team.enabled }); await refreshTeams(); } catch (error) { toast(error.message); }
      }));
      if (team.enabled && teamsData.enabled) footer.append(button("用于新对话", () => { $("home-team").value = team.id; navigate("tasks"); $("home-input").focus(); }));
      row.append(footer); list.append(row);
    }
  }

  async function teamEditor(team) {
    const agents = (await api("/api/agents")).agents;
    const body = openDialog(team ? `编辑 ${team.name}` : "创建 Agent Team", "手动编辑各个角色，或描述任务，让模型先组成团队。保存配置后可在首页启用。");
    let id, name, description; const roles = el("div", "team-role-editor");
    function addRole(role = {}) {
      const row = el("div", "team-role-row");
      field(row, "角色名称（英文标识）", `role-name-${roles.children.length}-${Date.now()}`, role.name || "");
      field(row, "执行 Agent", `role-agent-${roles.children.length}-${Date.now()}`, role.agentType || "general-purpose", { choices: agents.filter((a) => a.enabled).map((a) => [a.name, a.name]) });
      field(row, "角色职责", `role-prompt-${roles.children.length}-${Date.now()}`, role.prompt || "", { rows: 3 });
      row.append(button("移除此角色", () => row.remove(), "editor-remove")); roles.append(row);
    }
    if (!team) requirements(body, "team", (d) => { id.value = d.id || ""; name.value = d.name || ""; description.value = d.description || ""; roles.replaceChildren(); for (const role of d.roles || []) addRole(role); });
    const grid = el("div", "editor-grid"); body.append(grid);
    id = field(grid, "团队标识", "edit-team-id", team?.id, { disabled: Boolean(team), placeholder: "research-team" });
    name = field(grid, "团队名称", "edit-team-name", team?.name, { placeholder: "研究与核验团队" });
    description = field(body, "团队任务", "edit-team-description", team?.description, { rows: 2 });
    body.append(el("h3", "", "团队角色"), roles, button("＋ 添加角色", () => addRole(), "editor-generate"));
    for (const role of team?.roles || [{}]) addRole(role);
    actions("保存团队", async () => {
      const values = [...roles.children].map((row) => { const fields = row.querySelectorAll("input,select,textarea"); return { name: fields[0].value, agentType: fields[1].value, prompt: fields[2].value }; });
      await request("teams", { id: id.value, name: name.value, description: description.value, roles: values, edit: Boolean(team) }); await refreshTeams();
    });
  }

  async function ragManager() {
    const data = await request("rag");
    const body = openDialog("外接 RAG 知识库", "配置检索端口后，对话可通过 KnowledgeSearch 检索来源片段。");
    body.append(el("p", "editor-hint", "通用接口：POST { query, topK, collection? }，返回 { results: [{ text, source?, title?, score? }] }。可通过适配服务连接现有知识库。"));
    for (const c of data.connections) {
      const row = el("article", "rag-row");
      row.append(el("strong", "", `${c.name} · ${c.enabled ? "已启用" : "已关闭"}`), el("small", "", c.url));
      const controls = el("div", "settings-row-actions"); controls.append(button("编辑", () => ragEditor(c)), button(c.enabled ? "关闭" : "启用", () => action(async () => { await request("rag", { op: "state", id: c.id, enabled: !c.enabled }); modalBusy = false; await ragManager(); })), button("测试检索", () => ragTest(c))); row.append(controls); body.append(row);
    }
    if (!data.connections.length) body.append(el("p", "settings-empty", "还没有知识库连接。"));
    $("editor-actions").append(button("关闭", close), button("＋ 添加知识库", () => ragEditor(), "primary"));
  }
  function ragEditor(c) {
    const body = openDialog(c ? `编辑 ${c.name}` : "添加知识库连接", "填写你自己的检索 API。密钥仅在本机保存。");
    const id = field(body, "连接标识", "edit-rag-id", c?.id || "", { disabled: Boolean(c) });
    const name = field(body, "知识库名称", "edit-rag-name", c?.name || "");
    const url = field(body, "检索端口 URL", "edit-rag-url", c?.url || "", { placeholder: "http://127.0.0.1:8000/retrieve" });
    const key = field(body, "API 密钥（Bearer，可选）", "edit-rag-key", "", { type: "password", placeholder: c?.hasKey ? "留空保留原密钥" : "" });
    const collection = field(body, "集合标识（可选）", "edit-rag-collection", c?.collection || "");
    const topK = field(body, "每次返回片段数（1–20）", "edit-rag-topk", c?.topK || 5, { type: "number" });
    actions("保存知识库", async () => { await request("rag", { id: id.value, name: name.value, url: url.value, apiKey: key.value, collection: collection.value, topK: Number(topK.value) }); key.value = ""; });
  }
  function ragTest(c) {
    const body = openDialog(`测试检索 · ${c.name}`, "输入查询，查看端口实际返回的片段。");
    const query = field(body, "检索问题", "rag-test-query", "", { rows: 2 });
    const results = el("div", "rag-test-results"); body.append(results);
    $("editor-actions").append(button("返回", ragManager), button("检索", () => action(async () => {
      const response = await request("rag", { op: "search", id: c.id, query: query.value }); results.replaceChildren();
      for (const doc of response.documents) { const row = el("article", "rag-row"); row.append(el("strong", "", doc.title || doc.source || "来源片段"), el("p", "", doc.text)); results.append(row); }
      if (!response.documents.length) results.append(el("p", "", "本次检索没有返回片段。"));
    }), "primary"));
  }

  $("editor-close").addEventListener("click", close);
  $("editor-overlay").addEventListener("click", (event) => { if (event.target === $("editor-overlay")) close(); });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") close(); });
  $("agent-create").addEventListener("click", () => agentEditor());
  $("mcp-add").addEventListener("click", mcpEditor);
  $("skill-local-path").addEventListener("click", localSkillEditor);
  $("teams-create").addEventListener("click", () => teamEditor().catch((e) => toast(e.message)));
  $("teams-global").addEventListener("click", async () => { try { await request("teams", { op: "global", enabled: !teamsData.enabled }); await refreshTeams(); } catch (error) { toast(error.message); } });
  $("library-rag").addEventListener("click", () => ragManager().catch((e) => toast(e.message)));
  $("settings-nav").querySelectorAll("[data-setting]").forEach((b) => b.addEventListener("click", () => { selectedSettings = b.dataset.setting; void renderSettings(); }));
  $("thread-team").addEventListener("change", async (event) => {
    if (getBusy() || !getSessionId()) return;
    try { await api(`/api/sessions/${getSessionId()}/team`, { method: "POST", body: JSON.stringify({ team: event.target.value }) }); toast("当前对话的团队设置已更新"); }
    catch (error) { toast(error.message); await changed("session"); }
  });
  let currentEffort = "", effortBusy = false;
  async function refreshPreferences({ preserveMode = false } = {}) {
    const data = await request("settings");
    if (!preserveMode) $("home-mode").value = data.settings.mode || "default";
    currentEffort = data.settings.effortLevel || "";
    for (const id of ["home-effort", "thread-effort"]) $(id).value = currentEffort;
    document.body.classList.toggle("reduce-motion", data.settings.prefersReducedMotion === true);
  }
  for (const id of ["home-effort", "thread-effort"]) $(id).addEventListener("change", async (event) => {
    if (effortBusy || getBusy()) { event.target.value = currentEffort; return; }
    effortBusy = true;
    for (const selectId of ["home-effort", "thread-effort"]) $(selectId).disabled = true;
    try { await request("settings", { effortLevel: event.target.value }); await refreshPreferences({ preserveMode: true }); }
    catch (error) { for (const selectId of ["home-effort", "thread-effort"]) $(selectId).value = currentEffort; toast(error.message); }
    finally { effortBusy = false; for (const selectId of ["home-effort", "thread-effort"]) $(selectId).disabled = getBusy(); }
  });
  return { agentEditor, refreshTeams, refreshPreferences, openOfficial() { selectedSettings = "official"; navigate("settings"); }, open: async (view) => {
    if (view === "settings") await renderSettings();
    else if (view === "teams") await refreshTeams();
    else if (view === "power-settings") await updatePowerSettings();
  }, setSessionTeam: (team) => {
    const select = $("thread-team");
    if (team && ![...select.options].some((o) => o.value === team)) { const option = el("option", "", "原团队已关闭"); option.value = team; option.disabled = true; select.append(option); }
    select.value = team || "off";
  }, syncBusy: (busy) => { $("thread-team").disabled = busy; } };
}
