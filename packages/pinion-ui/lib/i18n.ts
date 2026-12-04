export type Locale = "zh-CN" | "en";

export const LOCALE_STORAGE_KEY = "pinion.locale";

export const LOCALE_OPTIONS: ReadonlyArray<{ id: Locale; label: string; shortLabel: string }> = [
  { id: "zh-CN", label: "简体中文", shortLabel: "中文" },
  { id: "en", label: "English", shortLabel: "EN" },
];

export const MESSAGES = {
  "zh-CN": {
    // Top bar & common
    "app.subtitle": "Pi 代理控制台",
    "app.piMissing": "未找到 pi 可执行文件 — 请配置 PI_BINARY",
    "nav.toggleSidebar": "切换侧边栏",
    "nav.closeSidebar": "关闭侧边栏",
    "nav.files": "文件",
    "nav.toggleFiles": "切换文件浏览器",
    "nav.git": "Git",
    "nav.toggleGit": "切换 Git 变更面板",
    "nav.processes": "进程",
    "nav.runningProcesses": "运行中的 pi 进程",
    "nav.theme": "主题",
    "nav.language": "语言",

    // Empty state
    "empty.noSession": "未选择会话",
    "empty.noSessionDesc": "新建一个会话即可开始与 Pi 代理对话。",
    "action.newSession": "新建会话",
    "action.startSession": "启动会话",
    "action.cancel": "取消",
    "action.close": "关闭",
    "action.refresh": "刷新",
    "action.retry": "重试",
    "action.send": "发送",
    "action.stop": "停止",
    "action.kill": "强杀",

    // Sidebar
    "sidebar.searchPlaceholder": "搜索项目与会话…",
    "sidebar.emptyProjects": "暂无项目。点击下方按钮添加项目目录以开始使用。",
    "sidebar.noMatches": "无匹配项。",
    "sidebar.missing": "目录不存在",
    "sidebar.newSessionIn": "在 {name} 中新建会话",
    "sidebar.unpinProject": "取消固定项目",
    "sidebar.newSessionHere": "在此目录新建会话",
    "sidebar.msgs": "{count} 条消息",
    "sidebar.deleteSession": "删除会话",
    "sidebar.deleteConfirm": "确定删除此会话？（pi 磁盘上的原始会话文件仍会保留）",
    "sidebar.addProject": "添加项目",
    "sidebar.addProjectFolder": "添加项目文件夹",
    "sidebar.pathPlaceholder": "输入项目绝对路径",
    "sidebar.footer": "本地优先 · sqlite ·",
    "sidebar.dotWorking": "代理正在运行",
    "sidebar.dotIdle": "pi 进程已挂载（空闲，发送消息立即唤醒）",
    "sidebar.newSubSession": "在此主会话下新建子会话",
    "sidebar.subSessionTitle": "新建子会话",
    "sidebar.subSessionDesc": "挂靠在主会话「{parent}」下的独立二级子会话。",
    "sidebar.subCount": "{count} 个子会话",
    "sidebar.edaWorkspace": "EasyEDA 工作区",
    "sidebar.edaSync": "同步 EasyEDA 工程",
    "sidebar.edaCurrent": "当前打开",
    "sidebar.edaOffline": "未连接 EasyEDA 桥接",
    "sidebar.groupPersonal": "个人",
    "sidebar.groupMyTeam": "我的团队",
    "sidebar.groupJoined": "我参与的",
    "sidebar.groupLocal": "本地项目",
    "nav.settings": "设置",
    "settings.title": "设置中心",
    "settings.tabModels": "模型与订阅接入",
    "settings.tabCustom": "自定义中转 / 本地",
    "settings.tabGeneral": "语言与外观",
    "settings.oauthTitle": "订阅账号直登（OAuth / 验证码）",
    "settings.oauthDesc": "支持 ChatGPT / Codex、GitHub Copilot、Kimi Code、SuperGrok 等订阅账号。点击下方按钮将打开隔离环境的 Pi 登录终端，输入 /login 按提示完成授权后点击刷新即可。",
    "settings.launchOAuth": "打开 Pi 订阅登录终端 (/login)",
    "settings.apiKeyTitle": "订阅套餐 Key 与常规 API Key",
    "settings.apiKeyDesc": "凭据保存在独立目录 pi-home/auth.json 中，保存后立即生效，无需重启。",
    "settings.configured": "已配置",
    "settings.save": "保存",
    "settings.remove": "移除",
    "settings.keyPlaceholder": "输入 API Key…",
    "settings.customTitle": "自定义 OpenAI 兼容端点 / 本地模型",
    "settings.customDesc": "支持 Ollama、LM Studio、OneAPI / NewAPI 中转站，写入 pi-home/models.json。",
    "settings.providerId": "提供商 ID（如 ollama / my-proxy）",
    "settings.baseUrl": "Base URL（如 http://localhost:11434/v1）",
    "settings.modelsList": "模型 ID（逗号分隔，如 deepseek-chat, qwen2.5-coder:7b）",
    "settings.addEndpoint": "保存端点",
    "settings.languageLabel": "界面语言",
    "settings.languageDesc": "切换控制台界面显示语言，实时生效。",
    "settings.themeLabel": "外观主题",
    "settings.saved": "已保存",
    "chat.selectModel": "选择模型",
    "chat.emptyTitle": "准备开始硬件设计",
    "chat.emptyDesc": "Pi 在当前目录具备文件与工具能力，输入需求即可开始对话。",
    "chat.hint1": "帮我梳理当前工程目录结构与入口",
    "chat.hint2": "检查并总结当前项目的已有文档与配置",
    "chat.hint3": "帮我规划一个嵌入式硬件模块方案",

    // New session modal
    "newModal.title": "新建会话",
    "newModal.descPrefix": "将启动一个独立的",
    "newModal.descSuffix": "子进程。",
    "newModal.name": "名称",
    "newModal.namePlaceholder": "例如：STM32 最小系统选型",
    "newModal.cwd": "工作目录（工具沙箱）",
    "newModal.cwdPlaceholder": "输入项目目录路径",
    "newModal.cwdRequired": "必须填写工作目录。",
    "newModal.provider": "模型提供商（可选）",
    "newModal.model": "模型名称（可选）",
    "newModal.createFailed": "创建会话失败",

    // Composer
    "composer.placeholderIdle": "输入任意内容…（Shift+Enter 换行，/ 命令，@ 文件）",
    "composer.placeholderStreaming": "代理正在工作中… 输入可随时纠偏或追加排队（Enter）",
    "composer.attachImages": "添加图片附件",
    "composer.steer": "即时纠偏",
    "composer.followUp": "排队追问",
    "composer.steeringCount": "{count} 条纠偏中",
    "composer.queuedCount": "{count} 条排队中",

    // Process panel
    "proc.title": "运行中的 pi 进程",
    "proc.serverBadge": "服务端",
    "proc.working": "运行中",
    "proc.idle": "空闲",
    "proc.stopTitle": "优雅停止（SIGTERM）— 下次发消息会自动重启",
    "proc.killTitle": "强制结束（SIGKILL）— 进行中的输出会丢失",
    "proc.lastActive": "上次活跃",
    "proc.empty": "当前没有运行中的 pi 进程。它们会按需启动并在空闲后自动回收。",
    "proc.footerPrefix": "空闲回收策略：",
    "proc.footerSuffix": " · 已停止的会话在下次发消息时自动拉起。",
    "proc.never": "不自动回收",
    "proc.confirmForce": "确定强制结束{what}？进行中的输出将丢失。",
    "proc.confirmStop": "确定停止{what}？下次发送消息会自动重启。",
    "proc.whatServer": "服务端元数据进程",
    "proc.whatSession": "此 pi 进程",

    // Git panel
    "git.changes": "变更",
    "git.loading": "加载中…",
    "git.notRepo": "非 Git 仓库",
    "git.notRepoDesc": "当前目录不在 Git 工作区内。",
    "git.noChanges": "无变更",
    "git.cleanTree": "工作区干净。",
    "git.filesSummary": "{count} 个文件 · ",
    "git.truncated": "仅展示前 {count} 个变更文件。",
    "git.refreshTitle": "刷新变更",
    "git.collapseTitle": "收起到侧边栏",
    "git.expandTitle": "展开到全屏",
    "git.closeTitle": "关闭 Git 变更面板",
  },
  en: {
    "app.subtitle": "Pi agent console",
    "app.piMissing": "pi binary not found — set PI_BINARY",
    "nav.toggleSidebar": "Toggle sidebar",
    "nav.closeSidebar": "Close sidebar",
    "nav.files": "Files",
    "nav.toggleFiles": "Toggle file browser",
    "nav.git": "Git",
    "nav.toggleGit": "Toggle git changes",
    "nav.processes": "Processes",
    "nav.runningProcesses": "Running pi processes",
    "nav.theme": "Theme",
    "nav.language": "Language",

    "empty.noSession": "No session selected",
    "empty.noSessionDesc": "Create one to start chatting with your Pi agent.",
    "action.newSession": "New session",
    "action.startSession": "Start session",
    "action.cancel": "Cancel",
    "action.close": "Close",
    "action.refresh": "Refresh",
    "action.retry": "Retry",
    "action.send": "Send",
    "action.stop": "Stop",
    "action.kill": "Kill",

    "sidebar.searchPlaceholder": "Search projects & sessions…",
    "sidebar.emptyProjects": "No projects yet. Add a folder below to get started.",
    "sidebar.noMatches": "No matches.",
    "sidebar.missing": "missing",
    "sidebar.newSessionIn": "New session in {name}",
    "sidebar.unpinProject": "Unpin project",
    "sidebar.newSessionHere": "New session here",
    "sidebar.msgs": "{count} msgs",
    "sidebar.deleteSession": "Delete session",
    "sidebar.deleteConfirm": "Delete this session? (pi's own session file is kept on disk)",
    "sidebar.addProject": "Add project",
    "sidebar.addProjectFolder": "Add project folder",
    "sidebar.pathPlaceholder": "/absolute/path/to/project",
    "sidebar.footer": "Local-first · sqlite ·",
    "sidebar.dotWorking": "Agent working in this session",
    "sidebar.dotIdle": "pi process attached — idle, respawns instantly",
    "sidebar.newSubSession": "New sub-session under this session",
    "sidebar.subSessionTitle": "New sub-session",
    "sidebar.subSessionDesc": "Nested sub-session attached under \"{parent}\".",
    "sidebar.subCount": "{count} sub",
    "sidebar.edaWorkspace": "EasyEDA Workspace",
    "sidebar.edaSync": "Sync EasyEDA projects",
    "sidebar.edaCurrent": "open",
    "sidebar.edaOffline": "EasyEDA bridge offline",
    "sidebar.groupPersonal": "Personal",
    "sidebar.groupMyTeam": "My Teams",
    "sidebar.groupJoined": "Joined",
    "sidebar.groupLocal": "Local Projects",
    "nav.settings": "Settings",
    "settings.title": "Settings",
    "settings.tabModels": "Models & Subscriptions",
    "settings.tabCustom": "Custom / Local Endpoints",
    "settings.tabGeneral": "Language & Appearance",
    "settings.oauthTitle": "Subscription Sign-In (OAuth / Device Flow)",
    "settings.oauthDesc": "Supports ChatGPT/Codex, GitHub Copilot, Kimi Code, SuperGrok, etc. Click below to open an isolated Pi terminal, run /login, then click Refresh.",
    "settings.launchOAuth": "Open Pi Login Terminal (/login)",
    "settings.apiKeyTitle": "Plan Keys & Provider API Keys",
    "settings.apiKeyDesc": "Saved to isolated pi-home/auth.json and applied immediately without restarting.",
    "settings.configured": "Configured",
    "settings.save": "Save",
    "settings.remove": "Remove",
    "settings.keyPlaceholder": "Enter API Key…",
    "settings.customTitle": "Custom OpenAI-Compatible / Local Endpoints",
    "settings.customDesc": "Supports Ollama, LM Studio, vLLM, and proxy gateways in pi-home/models.json.",
    "settings.providerId": "Provider ID (e.g. ollama / my-proxy)",
    "settings.baseUrl": "Base URL (e.g. http://localhost:11434/v1)",
    "settings.modelsList": "Model IDs (comma-separated, e.g. deepseek-chat)",
    "settings.addEndpoint": "Save endpoint",
    "settings.languageLabel": "Interface Language",
    "settings.languageDesc": "Switch the console UI language immediately.",
    "settings.themeLabel": "Appearance Theme",
    "settings.saved": "Saved",
    "chat.selectModel": "Select model",
    "chat.emptyTitle": "What should we build?",
    "chat.emptyDesc": "Pi has file tools in this workspace. Ask anything to get started.",
    "chat.hint1": "Explain this project structure and where to start",
    "chat.hint2": "Review existing docs and configuration files",
    "chat.hint3": "Help me plan an embedded hardware module",

    "newModal.title": "New session",
    "newModal.descPrefix": "Spawns a dedicated",
    "newModal.descSuffix": "process.",
    "newModal.name": "Name",
    "newModal.namePlaceholder": "e.g. Refactor auth module",
    "newModal.cwd": "Working directory (tool sandbox)",
    "newModal.cwdPlaceholder": "/path/to/project",
    "newModal.cwdRequired": "Working directory is required.",
    "newModal.provider": "Provider (optional)",
    "newModal.model": "Model (optional)",
    "newModal.createFailed": "Failed to create session",

    "composer.placeholderIdle": "Ask anything…  (Shift+Enter for newline, / commands, @ files)",
    "composer.placeholderStreaming": "Agent is working… type to steer or queue a follow-up (Enter)",
    "composer.attachImages": "Attach images",
    "composer.steer": "Steer",
    "composer.followUp": "Follow-up",
    "composer.steeringCount": "{count} steering",
    "composer.queuedCount": "{count} queued",

    "proc.title": "Running pi processes",
    "proc.serverBadge": "server",
    "proc.working": "working",
    "proc.idle": "idle",
    "proc.stopTitle": "Stop gracefully (SIGTERM) — the next prompt respawns it",
    "proc.killTitle": "Force kill (SIGKILL) — in-flight output is lost",
    "proc.lastActive": "last active",
    "proc.empty": "No pi processes running. They spawn on demand and are reaped when idle.",
    "proc.footerPrefix": "Idle processes are reaped after",
    "proc.footerSuffix": " · stopped sessions respawn on the next prompt.",
    "proc.never": "never (reaping disabled)",
    "proc.confirmForce": "Force kill {what}? In-flight output is lost.",
    "proc.confirmStop": "Stop {what}? The next prompt respawns it.",
    "proc.whatServer": "the server metadata process",
    "proc.whatSession": "this pi process",

    "git.changes": "Changes",
    "git.loading": "Loading…",
    "git.notRepo": "Not a git repository",
    "git.notRepoDesc": "This folder is not inside a git working tree.",
    "git.noChanges": "No changes",
    "git.cleanTree": "Working tree is clean.",
    "git.filesSummary": "{count} files · ",
    "git.truncated": "Showing the first {count} changed files.",
    "git.refreshTitle": "Refresh changes",
    "git.collapseTitle": "Collapse to side panel",
    "git.expandTitle": "Expand to full size",
    "git.closeTitle": "Close git changes",
  },
} as const;

export type MessageKey = keyof (typeof MESSAGES)["zh-CN"];

export function loadLocale(): Locale {
  if (typeof window === "undefined") return "zh-CN";
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (saved === "zh-CN" || saved === "en") return saved;
  } catch {
    /* ignore */
  }
  return "zh-CN";
}

export function saveLocale(locale: Locale): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    /* ignore */
  }
}

export function translate(
  locale: Locale,
  key: MessageKey,
  vars?: Record<string, string | number>,
): string {
  const dict = MESSAGES[locale] ?? MESSAGES["zh-CN"];
  let text: string = dict[key] ?? MESSAGES.en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}
