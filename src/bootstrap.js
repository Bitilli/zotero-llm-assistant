/*
 * Zotero LLM Assistant
 *
 *   1) "大模型助手": a draggable floating chat panel inside the Zotero
 *      main window (工具 → 大模型助手（悬浮窗）, Ctrl+Alt+A, or the ↗ button in the
 *      item pane section). The panel always stays inside the main Zotero window.
 *
 *   The public build intentionally disables the localhost code-execution bridge
 *   and the local self-update channel.
 */

const PLUGIN_VERSION = "3.2.14";
// Public releases do not expose the localhost write bridge.
const SHARED_BUILD = true;
// Zotero 9 rebuilds and empties plugin item-pane section bodies in some
// situations, so this entry point is disabled; the toolbar button, the
// Tools menu, Ctrl+Shift+A and the reader selection popup are used instead.
const PANE_SECTION_ENABLED = false;
const ENDPOINT = "";
const TOKEN = "";

const PANE_ID = "zotero-llm-assistant-pane3";
const PANEL_ID = "zotero-llm-assistant-float";
const PLUGIN_ID = "zotero-llm-assistant@bitilli";
const PREF = "llm-assistant.";
const DEFAULT_API_URL = "https://api.deepseek.com/chat/completions";
const DEFAULT_MODEL = "deepseek-chat";
const DEFAULT_MAX_CHARS = 200000;
const HISTORY_CONTEXT_LIMIT = 30;
// Model that can actually see images (verified against the DeepSeek API:
// deepseek-flash reads pictures, deepseek-v4-pro does not).
const DEFAULT_VISION_MODEL = "deepseek-flash";

const PANEL_HINT_MULTI = "（当前选中多篇文献时，回答请按文献分条说明）";

const SYSTEM_PROMPT =
  "你是一位地球科学领域的科研助手，熟悉海洋地质、火山学、IODP 岩心描述、火山灰地层学"
  + "与生物地层学。请用中文回答，专业、准确、简洁；不确定的地方要明说。"
  + "回答尽量给出可核查的细节（深度、岩性、年龄、参考文献等）。"
  + "如果用户在【文献信息】里提供了摘要或 PDF 全文，就只依据这些材料回答，"
  + "不要因为无法联网核实就说“无法访问全文”；PDF 全文会由插件自动读取，"
  + "界面不存在“PDF全文”或“摘要”勾选项。严禁提示用户勾选、开启或重新选择这些选项。"
  + "只有在材料里确实没有相关信息时，才说明“当前提供的文本未包含该信息”。";

const PRESETS = [
  ["中文摘要", "请用中文写一段 200 字左右的摘要式总结，说明研究对象、方法、主要结论。"],
  ["一句话结论", "用一句话概括这篇文献最核心的结论。"],
  ["方法与数据", "这篇文献用了什么方法和数据？分条列出，尽量具体。"],
  ["生词音标",
    "把这段文字里较难的单词（尤其是专业术语）逐个列出，每个给出：英式音标、美式音标、"
    + "词性、中文意思；最后挑出 3 个关键词说明它在这段里的具体含义。",
    true],
  ["创新点", "这篇文献相对前人研究的新意在哪里？"],
  ["局限与争议", "这篇文献有哪些局限、不确定性或可能的争议点？"],
  ["术语解释", "把文中关键专业术语列出来并用中文解释。"],
  ["翻译标题与摘要", "把标题和摘要翻译成中文。"],
];

var chromeHandle;
var aiRegistered = false;
var menusRegistered = false;
var readerHooksRegistered = false;

const DEFAULT_UPDATE_SOURCE = "";

/** Rolling in-memory error trail, also shown in the diagnostics view. */
var errorLog = [];

/** Small diagnostic trail that the bridge can report back to the local assistant. */
var diag = { lastError: "", panel: "", window: "" };


/* ------------------------------------------------------------------ *
 *  helpers
 * ------------------------------------------------------------------ */

function log(msg) {
  try {
    Zotero.debug("[zotero-llm-assistant] " + msg);
  }
  catch (e) {
  }
}

function prefGet(name, fallback) {
  try {
    const value = Zotero.Prefs.get(PREF + name, true);
    return (value === undefined || value === null || value === "") ? fallback : value;
  }
  catch (e) {
    return fallback;
  }
}

function prefSet(name, value) {
  try {
    Zotero.Prefs.set(PREF + name, value, true);
  }
  catch (e) {
  }
}

function effectiveMaxChars() {
  const raw = parseInt(prefGet("maxChars", DEFAULT_MAX_CHARS), 10);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_MAX_CHARS;
  }
  // Migrate the old default to the new full-PDF default. Other user values
  // remain unchanged so an explicitly chosen smaller context limit is kept.
  return raw === 40000 ? DEFAULT_MAX_CHARS : raw;
}

function recordError(where, e) {
  const message = where + ": " + ((e && e.message) || e);
  diag.lastError = message;
  prefSet("lastError", message);
  errorLog.unshift(new Date().toLocaleTimeString() + "  " + message);
  if (errorLog.length > 20) {
    errorLog.length = 20;
  }
  log("ERROR " + message);
}

function sanitizeLegacyFulltextGuidance(text) {
  return String(text || "")
    .replace(/[^\n。]*(?:勾选|选择)[^\n。]*PDF\s*全文[^\n。]*(?:。|$)/gi, "")
    .replace(/[^\n。]*PDF\s*全文[^\n。]*(?:勾选|选择)[^\n。]*(?:。|$)/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Turn HTTP failures into something a human can act on. */
function friendlyError(message) {
  const text = String(message || "");
  const match = text.match(/HTTP (\d{3})/);
  if (!match) {
    if (/NetworkError|Failed to fetch|NS_ERROR|timed out/i.test(text)) {
      return "网络不通或超时（检查网络/代理）：" + text;
    }
    return text;
  }
  const code = match[1];
  const tail = text.replace(/^HTTP \d{3}\s*/, "").slice(0, 200);
  const table = {
    400: "请求被拒绝（400），可能是模型名或参数不对",
    401: "API Key 无效或已过期（401），请在设置里重新填",
    402: "账户余额不足（402），请检查模型服务账户余额",
    403: "没有权限（403）",
    404: "接口地址不对（404），检查 API 地址",
    422: "参数不合法（422）",
    429: "请求太频繁被限流（429），等几秒再试",
    500: "模型服务端错误（500），稍后重试",
    502: "模型网关错误（502），稍后重试",
    503: "模型服务暂时不可用（503），稍后重试",
    504: "模型服务请求超时（504），稍后重试",
  };
  const hint = table[code] || ("HTTP " + code);
  return hint + (tail ? "｜" + tail : "");
}

/**
 * Set markup on an XHTML element. Setting innerHTML is not supported on elements
 * inside Zotero's XML/XUL documents, so fall back to parsing the markup as HTML
 * and importing the resulting nodes.
 */
function setHTML(node, html) {
  const doc = node.ownerDocument;
  // Never use innerHTML here: in Zotero's XML/XUL windows it parses as XML and
  // silently drops everything after the first unclosed tag, and in chrome
  // about:blank windows it silently strips every form control (button, input,
  // select). Parsing as HTML and importing the nodes works in both.
  const parsed = new DOMParser().parseFromString("<div id='llm-wrap'>" + html + "</div>", "text/html");
  const wrapper = parsed.getElementById("llm-wrap");
  const fragment = doc.createDocumentFragment();
  for (const child of Array.from(wrapper.childNodes)) {
    fragment.appendChild(doc.importNode(child, true));
  }
  node.replaceChildren(fragment);
}

function xhtml(doc, tag) {
  return doc.createElementNS("http://www.w3.org/1999/xhtml", tag);
}

function mainWindow() {
  try {
    return Zotero.getMainWindow();
  }
  catch (e) {
    return null;
  }
}

function focusedReaderAttachment() {
  try {
    const win = mainWindow();
    const activeWindow = Services.focus && Services.focus.activeWindow;
    if (activeWindow && activeWindow !== win) {
      for (const reader of Zotero.Reader._readers || []) {
        if (!reader || reader._isTabClosed) {
          continue;
        }
        if (reader._window === activeWindow || reader._iframeWindow === activeWindow) {
          const attachment = Zotero.Items.get(reader.itemID);
          if (attachment) {
            return attachment;
          }
        }
      }
    }
  }
  catch (e) {
  }
  return null;
}

function selectedTabAttachment() {
  try {
    const win = mainWindow();
    const tabs = win && win.Zotero_Tabs;
    if (!tabs || typeof tabs.getTabInfo !== "function") {
      return null;
    }
    const info = tabs.getTabInfo(tabs.selectedID);
    if (!info || !String(info.type || "").startsWith("reader")) {
      return null;
    }
    return Zotero.Items.get(info.data && info.data.itemID);
  }
  catch (e) {
    return null;
  }
}

/** The actual PDF attachment being read, not merely its parent paper. */
function activeReaderAttachment() {
  return focusedReaderAttachment() || selectedTabAttachment();
}

/** The bibliographic item behind the focused PDF reader. */
function readerItem() {
  const attachment = activeReaderAttachment();
  return attachment ? (attachment.parentItem || attachment) : null;
}

/** Target of a question: the open article first, then the selected item. */
function targetItem(win) {
  const fromReader = readerItem();
  if (fromReader) {
    return fromReader;
  }
  return selectedItem(win);
}

function itemTargetDescription(item, maxTitle) {
  const title = String((item && item.getField("title")) || "未命名条目");
  const compactTitle = title.length > maxTitle
    ? title.slice(0, maxTitle) + "…"
    : title;
  const creator = String((item && item.firstCreator) || "");
  const year = String((item && item.getField("year")) || "").trim();
  const compactParts = [compactTitle, creator, year].filter(Boolean);
  const fullParts = [title, creator, year].filter(Boolean);
  return {
    compact: compactParts.join(" · "),
    full: fullParts.join(" · "),
  };
}

function targetDescription(win) {
  const fromReader = readerItem();
  const items = fromReader ? [fromReader] : selectedItems(win);
  if (!items.length) {
    return {
      label: "未选中条目（自由提问）",
      full: "当前没有活动 PDF，也没有选中题录；本次为自由提问。",
    };
  }
  const details = items.map((item) => itemTargetDescription(item, 42));
  if (items.length > 1) {
    return {
      label: "选中 " + items.length + " 篇：" + details[0].compact + " 等",
      full: "当前选中 " + items.length + " 篇文献：\n"
        + details.map((entry, index) => (index + 1) + ". " + entry.full).join("\n"),
    };
  }
  const prefix = fromReader ? "正在看：" : "选中：";
  const activePDF = fromReader ? activeReaderAttachment() : null;
  const pdfTitle = activePDF ? String(activePDF.getField("title") || "PDF") : "";
  return {
    label: prefix + details[0].compact + (pdfTitle ? " · " + pdfTitle : ""),
    full: prefix + details[0].full + (pdfTitle ? "\n当前 PDF 附件：" + pdfTitle : ""),
  };
}

function targetLabel(win) {
  return targetDescription(win).label;
}

function selectedItem(win) {
  return selectedItems(win)[0] || null;
}

/** Regular items selected in the item list; PDF attachments map to their paper. */
function selectedItems(win) {
  try {
    const pane = (win && win.ZoteroPane) || Zotero.getActiveZoteroPane();
    const raw = pane && pane.getSelectedItems ? pane.getSelectedItems() : [];
    const out = [];
    const seen = {};
    for (const selected of raw || []) {
      const item = selected && selected.isAttachment() && selected.parentItem
        ? selected.parentItem
        : selected;
      if (!item || !item.isRegularItem || !item.isRegularItem() || seen[item.key]) {
        continue;
      }
      seen[item.key] = true;
      out.push(item);
    }
    return out;
  }
  catch (e) {
    return [];
  }
}

/** What a question should be about right now: the open PDF, else the selection. */
function readingTargets(win) {
  const reader = readerItem();
  if (reader) {
    return [reader];
  }
  return selectedItems(win);
}

var readingContextObserverID = null;
var readingContextPollTimer = 0;
var readingContextRefreshTimer = 0;

function readingContextKey(win) {
  const reader = readerItem();
  const items = reader ? [reader] : selectedItems(win);
  const source = reader ? "reader" : "selection";
  const attachment = reader ? activeReaderAttachment() : null;
  return source + ":" + items.map((item) => item.libraryID + "/" + item.key).join(",")
    + (attachment ? "|pdf:" + attachment.libraryID + "/" + attachment.key : "");
}

function refreshReadingContext(force) {
  try {
    const win = mainWindow();
    const panel = win && win.document.getElementById(PANEL_ID);
    if (!panel) {
      return;
    }
    const key = readingContextKey(win);
    if (!force && panel.__readingContextKey === key) {
      return;
    }
    panel.__readingContextKey = key;
    renderFloat(panel);
  }
  catch (e) {
    recordError("refreshReadingContext", e);
  }
}

function scheduleReadingContextRefresh(delay) {
  if (readingContextRefreshTimer) {
    clearTimeout(readingContextRefreshTimer);
  }
  readingContextRefreshTimer = setTimeout(() => {
    readingContextRefreshTimer = 0;
    refreshReadingContext(false);
  }, typeof delay === "number" ? delay : 100);
}

function registerReadingContextTracking() {
  if (readingContextObserverID !== null) {
    return;
  }
  try {
    readingContextObserverID = Zotero.Notifier.registerObserver({
      notify: (event, type) => {
        if ((type === "tab" && (event === "select" || event === "load"))
          || (type === "item" && event === "select")) {
          scheduleReadingContextRefresh(80);
        }
      },
    }, ["tab", "item"], "zotero-llm-assistant-reading-context");
  }
  catch (e) {
    recordError("registerReadingContextTracking", e);
  }
  if (!readingContextPollTimer) {
    // Also catches focus changes between separate reader windows, for which
    // Zotero does not emit an item/tab selection event.
    readingContextPollTimer = setInterval(() => refreshReadingContext(false), 350);
  }
}

function unregisterReadingContextTracking() {
  if (readingContextRefreshTimer) {
    clearTimeout(readingContextRefreshTimer);
    readingContextRefreshTimer = 0;
  }
  if (readingContextPollTimer) {
    clearInterval(readingContextPollTimer);
    readingContextPollTimer = 0;
  }
  if (readingContextObserverID !== null) {
    try {
      Zotero.Notifier.unregisterObserver(readingContextObserverID);
    }
    catch (e) {
    }
    readingContextObserverID = null;
  }
}

/**
 * The plugin sandbox does not expose AbortController, so fall back to a plain
 * cooperative token that streamChat checks between chunks.
 */
function makeAbort() {
  try {
    if (typeof AbortController !== "undefined") {
      const controller = new AbortController();
      return {
        aborted: false,
        signal: controller.signal,
        abort: () => {
          try {
            controller.abort();
          }
          catch (e) {
          }
        },
      };
    }
  }
  catch (e) {
  }
  const token = {
    aborted: false,
    signal: undefined,
    abort: () => {
      token.aborted = true;
    },
  };
  return token;
}


/* ------------------------------------------------------------------ *
 *  bridge endpoint (removed from the shared build)
 * ------------------------------------------------------------------ */

/* >>> BRIDGE-START >>> */
async function runCode(code) {
  let fn;
  try {
    fn = new Function(
      "Zotero", "Services", "ChromeUtils", "IOUtils", "PathUtils",
      "return (async () => {\n" + code + "\n})();"
    );
  }
  catch (e) {
    throw new Error("cannot compile code: " + e.message);
  }
  return await fn(Zotero, Services, ChromeUtils, IOUtils, PathUtils);
}

function LLMAssistantBridge() {}

LLMAssistantBridge.prototype = {
  supportedMethods: ["GET", "POST"],
  supportedDataTypes: "*",
  permitBookmarklet: false,

  init: async function (requestData) {
    const token = requestData.headers["X-LLM-Token"]
      || requestData.searchParams.get("token");
    if (token !== TOKEN) {
      return [403, "text/plain", "bad token\n"];
    }
    if (requestData.method === "GET") {
      const win = mainWindow();
      const doc = win && win.document;
      return [200, "application/json", JSON.stringify({
        ok: true,
        plugin: "zotero-llm-assistant",
        version: PLUGIN_VERSION,
        zotero: Zotero.version,
        ai: aiRegistered,
        menus: menusRegistered,
        panelInWindow: !!(doc && doc.getElementById(PANEL_ID)),
        diag: diag,
      })];
    }
    let payload = requestData.data;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      }
      catch (e) {
        payload = null;
      }
    }
    const code = payload && payload.code;
    const action = payload && payload.action;
    if (action) {
      try {
        if (action === "status") {
          return [200, "application/json", JSON.stringify({ ok: true, status: collectStatus() })];
        }
        if (action === "selftest") {
          return [200, "application/json", JSON.stringify({ ok: true, report: await selfTest() })];
        }
        if (action === "openpanel") {
          const panel = await ensurePanelAsync();
          return [200, "application/json", JSON.stringify({
            ok: !!panel, status: collectStatus(),
          })];
        }
        if (action === "checkupdate") {
          const result = await checkUpdate({
            interactive: false,
            install: payload.install === true,
          });
          return [200, "application/json", JSON.stringify({ ok: result.ok, result })];
        }
        return [400, "application/json", JSON.stringify({ ok: false, error: "unknown action" })];
      }
      catch (e) {
        recordError("action:" + action, e);
        return [200, "application/json", JSON.stringify({ ok: false, error: e.message })];
      }
    }
    if (!code) {
      return [400, "application/json", JSON.stringify({ ok: false, error: "no code provided" })];
    }
    log("run " + ((payload.note) || "(unnamed)") + " (" + code.length + " chars)");
    const started = Date.now();
    try {
      let result = await runCode(code);
      if (typeof result !== "string") {
        try {
          result = JSON.stringify(result, null, 2);
        }
        catch (e) {
          result = String(result);
        }
      }
      return [200, "application/json", JSON.stringify({
        ok: true, result: result || "", ms: Date.now() - started,
      })];
    }
    catch (e) {
      log("error: " + e);
      return [200, "application/json", JSON.stringify({
        ok: false,
        error: String((e && e.message) || e),
        stack: String((e && e.stack) || ""),
        ms: Date.now() - started,
      })];
    }
  },
};
/* <<< BRIDGE-END <<< */


/* ------------------------------------------------------------------ *
 *  shared AI logic
 * ------------------------------------------------------------------ */

function preferredPDF(item, preferredAttachment) {
  const preferred = typeof preferredAttachment === "number"
    || typeof preferredAttachment === "string"
    ? Zotero.Items.get(Number(preferredAttachment))
    : preferredAttachment;
  if (!preferred || !preferred.isFileAttachment
    || !preferred.isFileAttachment()
    || preferred.attachmentContentType !== "application/pdf") {
    return null;
  }
  if (item.id === preferred.id || preferred.parentItem === item
    || (preferred.parentItem && preferred.parentItem.id === item.id)) {
    return preferred;
  }
  return null;
}

function findPDF(item, preferredAttachment) {
  if (item && item.isFileAttachment && item.isFileAttachment()
    && item.attachmentContentType === "application/pdf") {
    return item;
  }
  const preferred = preferredPDF(item, preferredAttachment);
  if (preferred) {
    return preferred;
  }
  for (const id of item.getAttachments()) {
    const att = Zotero.Items.get(id);
    if (att && att.isFileAttachment() && att.attachmentContentType === "application/pdf") {
      return att;
    }
  }
  return null;
}

async function fullTextOf(item, preferredAttachment) {
  const att = findPDF(item, preferredAttachment);
  if (!att) {
    return { text: "", note: "没有 PDF 附件" };
  }
  try {
    const cacheFile = Zotero.Fulltext.getItemCacheFile(att);
    if (cacheFile && cacheFile.exists()) {
      return { text: (await Zotero.File.getContentsAsync(cacheFile.path)) || "", note: "" };
    }
    return { text: "", note: "PDF 还没建立全文索引" };
  }
  catch (e) {
    return { text: "", note: "读取全文失败：" + e.message };
  }
}

/** Does this item have a PDF whose full text is already indexed? */
function fullTextAvailable(item, preferredAttachment) {
  try {
    const att = findPDF(item, preferredAttachment);
    if (!att) {
      return { available: false, reason: "no-pdf", chars: 0, attachmentTitle: "" };
    }
    const cache = Zotero.Fulltext.getItemCacheFile(att);
    if (!cache || !cache.exists()) {
      return {
        available: false,
        reason: "not-indexed",
        chars: 0,
        attachmentTitle: att.getField("title") || "PDF",
      };
    }
    return {
      available: true,
      reason: "",
      chars: cache.fileSize || 0,
      attachmentTitle: att.getField("title") || "PDF",
    };
  }
  catch (e) {
    return { available: false, reason: "error", chars: 0, attachmentTitle: "" };
  }
}

/* ---------------- images for the vision model ---------------- */

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Read an image only when it is pasted into the question box.
 * This deliberately does not inspect the global clipboard on ask/send.
 */
async function imageFromPasteEvent(event) {
  try {
    const data = event && event.clipboardData;
    let file = null;
    let mimeHint = "";
    if (data && data.items) {
      for (const item of data.items) {
        if (item.kind === "file" && String(item.type || "").toLowerCase()
          .startsWith("image/")) {
          file = item.getAsFile();
          if (file) {
            mimeHint = String(item.type || "").toLowerCase();
            break;
          }
        }
      }
    }
    if (!file && data && data.files && data.files.length) {
      file = data.files[0];
    }
    if (!file) {
      return null;
    }
    const mime = String(file.type || mimeHint || "").toLowerCase();
    if (!mime.startsWith("image/")) {
      return null;
    }
    const bytes = await fileToUint8Array(file);
    if (bytes.length < 200 || bytes.length > 20 * 1024 * 1024) {
      return null;
    }
    return {
      bytes,
      mime,
      name: String(file.name || "").trim() || "粘贴的图片",
      source: "粘贴到输入框的图片",
      dataUrl: "data:" + mime + ";base64," + bytesToBase64(bytes),
    };
  }
  catch (e) {
    recordError("imageFromPasteEvent", e);
    return null;
  }
}

function fileToUint8Array(file) {
  if (typeof file.arrayBuffer === "function") {
    return file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result));
    reader.onerror = () => reject(reader.error || new Error("读取粘贴图片失败"));
    reader.readAsArrayBuffer(file);
  });
}

/** Attach an image to the last user message (OpenAI-compatible format). */
function messagesWithImage(messages, image) {
  const dataUrl = image.dataUrl
    || ("data:" + image.mime + ";base64," + bytesToBase64(image.bytes));
  const copy = messages.map((message) => ({ role: message.role, content: message.content }));
  for (let i = copy.length - 1; i >= 0; i--) {
    if (copy[i].role === "user") {
      copy[i] = {
        role: "user",
        content: [
          { type: "text", text: String(copy[i].content || "") },
          { type: "image_url", image_url: { url: dataUrl } },
        ],
      };
      break;
    }
  }
  return copy;
}

function imageSizeLabel(bytes) {
  const size = Number(bytes) || 0;
  if (size >= 1024 * 1024) {
    return (size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1) + " MB";
  }
  return Math.max(1, Math.round(size / 1024)) + " KB";
}

/** Draw the pending image inside the composer, never from the global clipboard. */
function renderImagePreview(root, session) {
  if (!root) {
    return;
  }
  const preview = root.querySelector('[data-el="imagePreview"]');
  if (!preview) {
    return;
  }
  const image = session && session.image && session.image.bytes ? session.image : null;
  preview.style.display = image ? "flex" : "none";
  const thumb = root.querySelector('[data-el="imageThumb"]');
  const name = root.querySelector('[data-el="imageName"]');
  const meta = root.querySelector('[data-el="imageMeta"]');
  if (!image) {
    if (thumb) {
      thumb.removeAttribute("src");
      thumb.removeAttribute("alt");
    }
    return;
  }
  if (thumb) {
    thumb.src = image.dataUrl
      || ("data:" + image.mime + ";base64," + bytesToBase64(image.bytes));
    thumb.alt = "待发送图片：" + (image.name || "粘贴的图片");
  }
  if (name) {
    name.textContent = image.name || "粘贴的图片";
  }
  if (meta) {
    meta.textContent = String(image.mime || "image").toUpperCase()
      + " · " + imageSizeLabel(image.bytes.length);
  }
}

const FIGURE_REF_RE = /(?:图|表)\s*([0-9]{1,2}|[一二三四五六七八九十]{1,3})|Fig(?:ure)?s?\.?\s*([0-9]{1,2}[a-z]?)|Tables?\s*([0-9]{1,2})/i;

/**
 * When the question mentions a figure/table, pull the caption and the text
 * around it out of the PDF text layer, so the (text-only) model at least sees
 * what the figure is described as.
 */
async function figureContext(items, question, preferredAttachment) {
  const match = String(question || "").match(FIGURE_REF_RE);
  if (!match) {
    return { label: "", text: "" };
  }
  const label = String(match[1] || match[2] || match[3] || "").trim();
  if (!label) {
    return { label: "", text: "" };
  }
  const isTable = /表|Table/i.test(match[0]);
  const needles = isTable
    ? ["表 " + label, "表" + label, "Table " + label, "Table " + label + "."]
    : ["图 " + label, "图" + label, "Fig. " + label, "Fig " + label,
       "Figure " + label, "Fig." + label];
  for (const item of items) {
    const { text } = await fullTextOf(item, preferredAttachment);
    if (!text) {
      continue;
    }
    const flat = text.replace(/\s+/g, " ");
    for (const needle of needles) {
      const at = flat.indexOf(needle);
      if (at >= 0) {
        return {
          label: (isTable ? "表 " : "图 ") + label,
          text: flat.slice(at, at + 1200),
        };
      }
    }
  }
  return { label: "", text: "" };
}

async function buildContext(items, question, preferredAttachment) {
  const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
  const parts = [];
  const push = (label, value) => {
    if (value) {
      parts.push(label + "：" + value);
    }
  };
  if (!list.length) {
    return { text: "", fulltextNote: "" };
  }
  if (list.length > 1) {
    parts.push("【本组共 " + list.length + " 篇文献】请针对这些文献综合回答；"
      + "需要逐篇说明时请按文献分条列出。");
  }
  parts.push("【自动上下文】摘要和 PDF 全文由插件自动读取；",
    "界面没有需要用户勾选的全文或摘要开关。");
  const maxChars = effectiveMaxChars();
  const perItem = list.length > 1
    ? Math.max(4000, Math.floor(maxChars / list.length))
    : maxChars;
  let fulltextNote = "";
  for (let index = 0; index < list.length; index++) {
    const item = list[index];
    if (list.length > 1) {
      parts.push("", "【文献 " + (index + 1) + "/" + list.length + "】");
    }
    push("标题", item.getField("title"));
    try {
      const creators = item.getCreators().map(
        (c) => [c.firstName, c.lastName].filter(Boolean).join(" ")
      );
      push("作者", creators.slice(0, 8).join("; ") + (creators.length > 8 ? " 等" : ""));
    }
    catch (e) {
    }
    push("期刊", item.getField("publicationTitle"));
    push("年份", item.getField("date"));
    push("卷期页", [item.getField("volume"), item.getField("issue"), item.getField("pages")]
      .filter(Boolean).join(" / "));
    push("DOI", item.getField("DOI"));
    push("摘要", item.getField("abstractNote"));
    const activePDF = list.length === 1
      ? preferredPDF(item, preferredAttachment)
      : null;
    if (activePDF) {
      push("当前打开的 PDF 附件", activePDF.getField("title") || "PDF");
    }
    const { text, note } = await fullTextOf(item, activePDF);
    if (note) {
      fulltextNote = fulltextNote ? (fulltextNote + "；" + note) : note;
    }
    if (text) {
      const clipped = text.length > perItem
        ? text.slice(0, perItem) + "\n……（后续已截断）"
        : text;
      parts.push("PDF 全文（共 " + text.length + " 字符，已送 "
        + Math.min(text.length, perItem) + " 字符）：\n" + clipped);
    }
  }
  // Figure / table question: hand the model the caption and the surrounding text.
  try {
    const figure = await figureContext(list, question,
      list.length === 1 ? preferredAttachment : null);
    if (figure.text) {
      parts.push("", "【" + figure.label + " 的图注与附近正文（从 PDF 文字层提取，图像本身未发送）】",
        figure.text);
    }
  }
  catch (e) {
    recordError("figureContext", e);
  }
  return { text: parts.join("\n"), fulltextNote };
}

/** A window of PDF text around a sentence, used for sentence-level questions. */
async function snippetContext(item, sentence, preferredAttachment) {
  try {
    if (!item || !sentence) {
      return "";
    }
    const { text } = await fullTextOf(item, preferredAttachment);
    if (!text) {
      return "";
    }
    const flat = text.replace(/\s+/g, " ");
    const needle = sentence.replace(/\s+/g, " ").slice(0, 40);
    const at = flat.indexOf(needle);
    if (at < 0) {
      return "";
    }
    return flat.slice(Math.max(0, at - 700), Math.min(flat.length, at + needle.length + 700));
  }
  catch (e) {
    return "";
  }
}

async function streamChat({ messages, model, signal, onDelta, onReasoning, image }) {
  const request = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + prefGet("apiKey", ""),
    },
    body: JSON.stringify({
      model,
      messages: image ? messagesWithImage(messages, image) : messages,
      stream: true,
      max_tokens: 4096,
    }),
  };
  if (signal) {
    request.signal = signal;
  }
  const resp = await fetch(prefGet("apiUrl", DEFAULT_API_URL), request);
  if (!resp.ok) {
    let text = "";
    try {
      text = await resp.text();
    }
    catch (e) {
    }
    throw new Error("HTTP " + resp.status + " " + text.slice(0, 300));
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  while (true) {
    if (signal && signal.aborted) {
      try {
        await reader.cancel();
      }
      catch (e) {
      }
      return;
    }
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (let line of lines) {
      line = line.trim();
      if (!line || line.charAt(0) === ":" || !line.startsWith("data:")) {
        continue;
      }
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") {
        return;
      }
      let json;
      try {
        json = JSON.parse(payload);
      }
      catch (e) {
        continue;
      }
      if (json.error) {
        throw new Error(json.error.message || JSON.stringify(json.error));
      }
      const delta = json.choices && json.choices[0] && json.choices[0].delta;
      if (!delta) {
        continue;
      }
      if (delta.reasoning_content && onReasoning) {
        onReasoning(delta.reasoning_content);
      }
      if (delta.content) {
        onDelta(delta.content);
      }
    }
  }
}

/** One question -> one streamed answer. Shared by the panel and the pane. */
async function runAsk({ session, item, items, question, refs, render,
  extra, activeAttachment, onToken, onThink, onDone }) {
  const list = (Array.isArray(items) ? items : (item ? [item] : [])).filter(Boolean);
  if (session.busy) {
    return;
  }
  if (!question) {
    session.status = "先写点问题吧";
    render();
    return;
  }
  if (!prefGet("apiKey", "")) {
    session.status = "还没填 API Key，点“设置”填一下";
    render();
    return;
  }
  const runEpoch = (session.runEpoch || 0) + 1;
  session.runEpoch = runEpoch;

  // Only an image explicitly pasted into the question box is attached.
  const pastedImage = session.image && session.image.bytes ? session.image : null;
  session.image = null;

  session.busy = true;
  session.status = "准备上下文…";
  render();

  let context = { text: "", fulltextNote: "" };
  if (list.length) {
    try {
      context = await buildContext(list, question, activeAttachment);
    }
    catch (e) {
      session.status = "读条目信息失败：" + e.message;
    }
    if (refs.ctx) {
      refs.ctx.textContent = "上下文：" + context.text.length + " 字符"
        + (context.fulltextNote ? "（" + context.fulltextNote + "）" : "");
    }
  }
  if (session.runEpoch !== runEpoch) {
    return;
  }

  const messages = [{ role: "system", content: SYSTEM_PROMPT }];
  if (context.text) {
    messages.push({ role: "user", content: "【文献信息】\n" + context.text });
  }
  if (extra) {
    const snippet = await snippetContext(list[0], extra, activeAttachment);
    if (snippet) {
      messages.push({
        role: "user",
        content: "【选中句子在 PDF 中的上下文（供你判断语义，不必逐字复述）】\n" + snippet,
      });
    }
  }
  if (session.runEpoch !== runEpoch) {
    return;
  }
  for (const m of session.messages.slice(-HISTORY_CONTEXT_LIMIT)) {
    const content = m.role === "assistant"
      ? sanitizeLegacyFulltextGuidance(m.content)
      : m.content;
    if (content) {
      messages.push({ role: m.role, content });
    }
  }
  messages.push({ role: "user", content: question });

  session.draft = question;
  session.answer = "";
  session.reasoning = "";
  session.status = "生成中…";
  render();

  const abort = makeAbort();
  session.abort = abort;
  const started = Date.now();
  try {
    const usingImage = !!pastedImage;
    await streamChat({
      messages,
      model: usingImage ? prefGet("visionModel", DEFAULT_VISION_MODEL)
        : prefGet("model", DEFAULT_MODEL),
      image: pastedImage,
      signal: abort.signal,
      onDelta: (text) => {
        if (session.runEpoch !== runEpoch) {
          return;
        }
        session.answer += text;
        if (onToken) {
          onToken(text);
        }
        else if (refs.out) {
          refs.out.innerHTML = markdownToHTML(session.answer);
          refs.out.scrollTop = refs.out.scrollHeight;
        }
      },
      onReasoning: (text) => {
        if (session.runEpoch !== runEpoch) {
          return;
        }
        session.reasoning += text;
        if (onThink) {
          onThink(text);
        }
        else if (refs.reason) {
          refs.reason.style.display = "block";
          refs.reason.textContent = session.reasoning;
        }
      },
    });
    if (session.runEpoch !== runEpoch) {
      return;
    }
    session.messages.push({ role: "user", content: question });
    session.messages.push({ role: "assistant", content: session.answer });
    session.status = "完成 · " + ((Date.now() - started) / 1000).toFixed(1) + " 秒 · "
      + session.answer.length + " 字"
      + (usingImage ? "（已用 " + prefGet("visionModel", DEFAULT_VISION_MODEL) + " 读图）" : "");
  }
  catch (e) {
    if (session.runEpoch !== runEpoch) {
      return;
    }
    session.status = abort.aborted ? "已停止" : ("出错：" + friendlyError(e.message || e));
    if (!abort.aborted) {
      recordError("ask", e);
    }
  }
  finally {
    if (session.runEpoch !== runEpoch) {
      return;
    }
    session.busy = false;
    session.abort = null;
    if (onDone) {
      try {
        onDone();
      }
      catch (e) {
        recordError("runAsk.onDone", e);
      }
    }
    render();
  }
}

async function saveNoteFor(target, session, setStatus) {
  const list = (Array.isArray(target) ? target : (target ? [target] : [])).filter(Boolean);
  if (!session.answer) {
    setStatus("还没有回答");
    return;
  }
  if (!list.length) {
    setStatus("没有选中文献，存不了笔记");
    return;
  }
  const escape = (text) => String(text)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const heading = list.length > 1
    ? ("大模型问答（" + list.length + " 篇文献）")
    : ("大模型助手：" + escape(session.draft));
  const sources = list.length > 1
    ? ("<p style='font-size:12px;'><b>涉及文献：</b><br>"
      + list.map((item, index) => (index + 1) + ". " + escape(item.getField("title") || ""))
        .join("<br>") + "</p>")
    : "";
  const html = "<h2>" + heading + "</h2>"
    + (list.length > 1 ? ("<p><b>问题：</b>" + escape(session.draft) + "</p>") : "")
    + "<div>" + markdownToHTML(session.answer) + "</div>"
    + sources
    + "<p style='color:gray;font-size:11px;'>" + new Date().toLocaleString()
    + " · " + prefGet("model", DEFAULT_MODEL) + " · 模型服务</p>";
  try {
    const note = new Zotero.Item("note");
    note.libraryID = list[0].libraryID;
    // One paper -> a child note of it; several -> a standalone note.
    if (list.length === 1) {
      note.parentID = list[0].id;
    }
    note.setNote(html);
    await note.saveTx();
    setStatus(list.length === 1
      ? "已存为该文献的子笔记 ✓"
      : "已存为独立笔记（含文献列表）✓");
  }
  catch (e) {
    setStatus("存笔记失败：" + e.message);
  }
}

const SETTINGS_HTML = [
  '<div style="display:flex;flex-direction:column;gap:8px;font-size:1em;">',
  '  <div style="font-weight:600;">大模型接口设置</div>',
  '  <label>API Key</label>',
  '  <input data-el="key" type="password" placeholder="sk-..." '
  + 'style="width:100%;box-sizing:border-box;font:inherit;">',
  '  <label>API 地址</label>',
  '  <input data-el="url" style="width:100%;box-sizing:border-box;font:inherit;">',
  '  <label>模型</label>',
  '  <input data-el="modelName" style="width:100%;box-sizing:border-box;font:inherit;">',
  '  <label>全文最多送多少字符</label>',
  '  <input data-el="maxChars" style="width:100%;box-sizing:border-box;font:inherit;">',
  '  <label>读图用的视觉模型（带图提问时自动切换）</label>',
  '  <input data-el="visionModel" style="width:100%;box-sizing:border-box;font:inherit;">',
  '  <div style="display:flex;gap:4px;flex-wrap:wrap;">',
  '    <button data-el="savecfg">保存</button>',
  '    <button data-el="test">测试连接</button>',
  '    <button data-el="back">返回</button>',
  '  </div>',
  '  <div data-el="cfgstatus" style="color:gray;text-align:center;"></div>',
  '  <div style="color:gray;font-size:.9em;">Key 只存在本机 Zotero 首选项'
    + '（extensions.zotero.llm-assistant.apiKey），除所配置 API 地址外不会发给任何地方。</div>',
  '</div>',
].join("\n");

/** Render the settings form into `container`; `back` is called by 返回. */
function mountSettings(container, session, back) {
  setHTML(container, SETTINGS_HTML);
  const q = (name) => container.querySelector('[data-el="' + name + '"]');
  q("key").value = prefGet("apiKey", "");
  q("url").value = prefGet("apiUrl", DEFAULT_API_URL);
  q("modelName").value = prefGet("model", DEFAULT_MODEL);
  q("maxChars").value = effectiveMaxChars();
  q("visionModel").value = prefGet("visionModel", DEFAULT_VISION_MODEL);
  q("savecfg").addEventListener("click", () => {
    prefSet("apiKey", q("key").value.trim());
    prefSet("apiUrl", q("url").value.trim() || DEFAULT_API_URL);
    prefSet("model", q("modelName").value.trim() || DEFAULT_MODEL);
    prefSet("maxChars", parseInt(q("maxChars").value, 10) || DEFAULT_MAX_CHARS);
    prefSet("visionModel", q("visionModel").value.trim() || DEFAULT_VISION_MODEL);
    q("cfgstatus").textContent = "已保存 ✓";
  });
  q("test").addEventListener("click", async () => {
    q("cfgstatus").textContent = "测试中…";
    try {
      const resp = await fetch(q("url").value.trim() || DEFAULT_API_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + q("key").value.trim(),
        },
        body: JSON.stringify({
          model: q("modelName").value.trim() || DEFAULT_MODEL,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 8,
        }),
      });
      const text = await resp.text();
      q("cfgstatus").textContent = resp.ok
        ? "连接成功 ✓"
        : "失败 HTTP " + resp.status + "：" + text.slice(0, 200);
    }
    catch (e) {
      q("cfgstatus").textContent = "失败：" + e.message;
    }
  });
  q("back").addEventListener("click", () => {
    session.showSettings = false;
    back();
  });
}


/* ------------------------------------------------------------------ *
 *  conversation store (kept in <Zotero data dir>/zotero-llm-assistant/sessions.json)
 * ------------------------------------------------------------------ */

const STORAGE_DIR = "zotero-llm-assistant";
const HISTORY_FILE = "sessions.json";

var sessions = [];
var activeSessionId = "";
var historyLoaded = false;
var historyTimer = 0;
var lastHistoryWrite = 0;

function historyPath() {
  return PathUtils.join(Zotero.DataDirectory.dir, STORAGE_DIR, HISTORY_FILE);
}

/** Fields that exist only while the plugin runs. */
function runtimeFields() {
  return {
    answer: "", reasoning: "", liveQuestion: "",
    status: "", busy: false, abort: null, runEpoch: 0,
    showSettings: false, showDiagnostics: false, collapsed: false,
    followBottom: true,
    image: null,
  };
}

function createSession(name, itemKey) {
  const session = Object.assign(runtimeFields(), {
    id: "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    name: name || ("对话 " + (sessions.length + 1)),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
    // Abstract and PDF full text are always included.
    abstract: true,
    // PDF full text is always included.
    fulltext: true,
    // itemKey = explicitly pinned by the user (📌 绑定文献)
    itemKey: "",
    // autoItemKey = the paper this conversation was started from; used only to
    // find the conversation again, never to override what you are reading now.
    autoItemKey: itemKey || "",
    // groupKeys = several papers pinned at once (📌 绑定 with a multi-selection)
    groupKeys: [],
  });
  sessions.unshift(session);
  activeSessionId = session.id;
  saveHistory();
  return session;
}

function sessionById(id) {
  for (const session of sessions) {
    if (session.id === id) {
      return session;
    }
  }
  return null;
}

function activeSession() {
  let session = sessionById(activeSessionId);
  if (!session) {
    session = sessions[0] || createSession();
    activeSessionId = session.id;
  }
  return session;
}

function sessionForItem(item) {
  if (!item) {
    return null;
  }
  const key = item.key;
  for (const session of sessions) {
    if (session.itemKey === key || session.autoItemKey === key) {
      return session;
    }
  }
  const title = (item.getField("title") || "").replace(/\s+/g, " ").slice(0, 24);
  return createSession(title || "新对话", key);
}

function deleteSession(id) {
  const index = sessions.findIndex((s) => s.id === id);
  if (index < 0) {
    return;
  }
  sessions.splice(index, 1);
  if (activeSessionId === id) {
    activeSessionId = sessions.length ? sessions[0].id : "";
  }
  saveHistory();
}

function historyPayload() {
  return {
    version: 1,
    activeId: activeSessionId,
    sessions: sessions.map((session) => ({
      id: session.id,
      name: session.name,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      messages: session.messages,
      abstract: true,
      fulltext: true,
      itemKey: session.itemKey || "",
      autoItemKey: session.autoItemKey || "",
      groupKeys: Array.isArray(session.groupKeys) ? session.groupKeys : [],
    })),
  };
}

async function loadHistory() {
  try {
    const path = historyPath();
    if (!(await IOUtils.exists(path))) {
      historyLoaded = true;
      return;
    }
    const info = await IOUtils.stat(path);
    const data = JSON.parse(await IOUtils.readUTF8(path));
    const list = Array.isArray(data.sessions) ? data.sessions : [];
    sessions = list.map((raw) => {
      const session = Object.assign(runtimeFields(), raw,
        { messages: Array.isArray(raw.messages) ? raw.messages : [] });
      session.abstract = true;
      session.fulltext = true;
      // Conversations saved by older builds treated their paper as pinned.
      // Move that to the "started from" field so they follow your reading again.
      if (session.itemKey && !session.autoItemKey) {
        session.autoItemKey = session.itemKey;
        session.itemKey = "";
      }
      return session;
    });
    activeSessionId = data.activeId || (sessions[0] ? sessions[0].id : "");
    lastHistoryWrite = info.lastModified || Date.now();
    historyLoaded = true;
    log("history loaded: " + sessions.length + " conversation(s)");
  }
  catch (e) {
    historyLoaded = true;
    recordError("loadHistory", e);
  }
}

/**
 * Never write a state that was not read from disk first: an unloaded (empty)
 * in-memory list must not overwrite a real history file.
 */
function saveHistory() {
  if (!historyLoaded) {
    return;
  }
  if (historyTimer) {
    clearTimeout(historyTimer);
  }
  historyTimer = setTimeout(async () => {
    historyTimer = 0;
    try {
      const dir = PathUtils.join(Zotero.DataDirectory.dir, STORAGE_DIR);
      await IOUtils.makeDirectory(dir, { ignoreExisting: true });
      const path = PathUtils.join(dir, HISTORY_FILE);
      await IOUtils.writeUTF8(path,
        JSON.stringify(historyPayload(), null, 1));
      const info = await IOUtils.stat(path);
      lastHistoryWrite = info.lastModified || Date.now();
    }
    catch (e) {
      recordError("saveHistory", e);
    }
  }, 400);
}

/** Pick up changes made to the file from outside (restored backup, sync, …). */
async function reloadHistoryIfChanged() {
  try {
    const path = historyPath();
    if (!(await IOUtils.exists(path))) {
      return false;
    }
    const info = await IOUtils.stat(path);
    if ((info.lastModified || 0) > lastHistoryWrite + 1000) {
      await loadHistory();
      return true;
    }
  }
  catch (e) {
    recordError("reloadHistoryIfChanged", e);
  }
  return false;
}

/* ---- history housekeeping (size / export / cleanup) ---- */

function humanSize(bytes) {
  if (bytes < 1024) {
    return bytes + " B";
  }
  if (bytes < 1024 * 1024) {
    return (bytes / 1024).toFixed(1) + " KB";
  }
  return (bytes / 1024 / 1024).toFixed(2) + " MB";
}

function historyStatsNow() {
  let messages = 0;
  for (const session of sessions) {
    messages += (session.messages || []).length;
  }
  let bytes = 0;
  try {
    bytes = JSON.stringify(historyPayload()).length;
  }
  catch (e) {
  }
  return { bytes, sessions: sessions.length, messages };
}

/** Delete conversations untouched for `days` days (never the last one). */
function pruneHistory(days) {
  const cutoff = Date.now() - days * 86400000;
  const keep = [];
  let removed = 0;
  for (const session of sessions) {
    const touched = session.updatedAt || session.createdAt || 0;
    if (touched && touched < cutoff && sessions.length - removed > 1) {
      removed++;
      continue;
    }
    keep.push(session);
  }
  if (removed) {
    sessions = keep;
    if (!sessionById(activeSessionId)) {
      activeSessionId = sessions[0] ? sessions[0].id : "";
    }
    saveHistory();
  }
  return removed;
}

/** Wipe every conversation except the current (now empty) one. */
function clearAllHistory() {
  const active = activeSession();
  active.messages = [];
  active.answer = "";
  active.reasoning = "";
  active.liveQuestion = "";
  active.itemKey = "";
  active.updatedAt = Date.now();
  sessions = [active];
  activeSessionId = active.id;
  saveHistory();
}

/** Write the whole history to a readable Markdown file next to the JSON. */
async function exportHistory() {
  const dir = PathUtils.join(Zotero.DataDirectory.dir, STORAGE_DIR);
  await IOUtils.makeDirectory(dir, { ignoreExisting: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  const path = PathUtils.join(dir, "导出-" + stamp + ".md");
  const lines = ["# AI 对话导出", "", "导出时间：" + new Date().toLocaleString(),
    "对话数：" + sessions.length, ""];
  for (const session of sessions) {
    lines.push("## " + session.name, "");
    if (session.itemKey) {
      lines.push("绑定文献 key：" + session.itemKey, "");
    }
    for (const message of session.messages || []) {
      if (message.role === "system") {
        continue;
      }
      lines.push(message.role === "user" ? "**你：** " + message.content
        : "**助手：** " + message.content, "");
    }
  }
  await IOUtils.writeUTF8(path, lines.join("\n"));
  return path;
}


/* ------------------------------------------------------------------ *
 *  floating draggable panel (one conversation per panel / window)
 * ------------------------------------------------------------------ */

const FLOAT_HEAD = [
  '<div data-el="head" class="ai-head" title="拖动窗口；双击最大化或还原">',
  '  <span class="ai-brand"><span class="ai-spark">✦</span>'
  + '<span class="ai-brand-text">大模型助手</span></span>',
  '  <span data-el="title" class="ai-title"></span>',
  '  <div class="ai-window-actions">',
  '    <button data-el="settings" title="设置">⚙</button>',
  '    <button data-el="diag" title="诊断与自检">ⓘ</button>',
  '    <button data-el="collapse" title="折叠／展开">—</button>',
  '    <button data-el="close" title="关闭（记录已保存）">✕</button>',
  '  </div>',
  '</div>',
  '<div data-el="sessionsbar" class="ai-sessionsbar">',
  '  <span class="ai-drag-dots" title="按住拖动窗口">⋮⋮</span>',
  '  <select data-el="sessions" title="切换对话"></select>',
  '  <button data-el="session-new" class="ai-compact" title="新建对话">＋</button>',
  '  <button data-el="session-rename" class="ai-compact" title="重命名这个对话">✎</button>',
  '  <button data-el="session-delete" class="ai-compact" title="删除这个对话">🗑</button>',
  '  <span class="ai-zoom-label">字号</span>',
  '  <button data-el="zoom-out" class="ai-compact" title="缩小字体">A－</button>',
  '  <button data-el="zoom-in" class="ai-compact" title="放大字体">A＋</button>',
  '  <button data-el="zoom-reset" class="ai-compact" title="恢复 100%">'
  + '<span data-el="zoomLabel">100%</span></button>',
  '</div>',
].join("\n");

const FLOAT_BODY = [
  '<div class="ai-context-bar">',
  '  <span class="ai-auto-pill" title="摘要和 PDF 全文都会自动提供给模型">'
  + '摘要 + PDF全文</span>',
  '  <span data-el="ftHint" class="ai-hint"></span>',
  '  <label class="ai-bind" title="把这个对话固定在某篇文献上">'
  + '<input type="checkbox" data-el="bind"><span>📌 绑定文献</span></label>',
  '  <span data-el="targetMode" class="ai-hint">实时跟随活动 PDF 或选中条目</span>',
  '  <span data-el="ctx" class="ai-context-count"></span>',
  '</div>',
  '<div data-el="chips" class="ai-chips"></div>',
  '<div data-el="reason" class="ai-reason" style="display:none;"></div>',
  '<div data-el="out" class="ai-transcript" tabindex="0"></div>',
  '<div data-el="composer" class="ai-composer">',
  '  <div data-el="imagePreview" class="ai-image-preview" style="display:none;">',
  '    <img data-el="imageThumb" class="ai-image-thumb" alt="">',
  '    <div class="ai-image-info">',
  '      <span data-el="imageName" class="ai-image-name"></span>',
  '      <span data-el="imageMeta" class="ai-image-meta"></span>',
  '    </div>',
  '    <button data-el="imgClear" class="ai-image-remove" '
  + 'title="移除这张图片">移除</button>',
  '  </div>',
  '  <textarea data-el="q" rows="3" class="ai-input" '
  + 'placeholder="想问什么？Ctrl+Enter 发送；图片可直接粘贴到这里"></textarea>',
  '</div>',
  '<div class="ai-toolbar">',
  '  <button data-el="send" class="ai-primary">发送</button>',
  '  <button data-el="stop" class="ai-danger">停止</button>',
  '  <button data-el="save">存为笔记</button>',
  '  <button data-el="copy" title="复制最后一条回答">复制回答</button>',
  '  <button data-el="copy-all" title="复制整个对话">复制全部</button>',
  '  <button data-el="clear">清空</button>',
  '  <button data-el="to-bottom" style="display:none;">↓ 最新</button>',
  '</div>',
  '<div class="ai-statusline"><span data-el="status" class="ai-status"></span></div>',
].join("\n");

const FLOAT_GRIP = [
  '<div data-el="resize-w" data-resize-handle="w" class="ai-resize ai-resize-w" '
  + 'title="拖动调整宽度"></div>',
  '<div data-el="resize-e" data-resize-handle="e" class="ai-resize ai-resize-e" '
  + 'title="拖动调整宽度"></div>',
  '<div data-el="resize-s" data-resize-handle="s" class="ai-resize ai-resize-s" '
  + 'title="拖动调整高度"></div>',
  '<div data-el="resize-sw" data-resize-handle="sw" class="ai-resize ai-resize-sw" '
  + 'title="拖动同时调整宽高"></div>',
  '<div data-el="grip" data-resize-handle="se" class="ai-resize ai-resize-se" '
  + 'title="拖动同时调整宽高"></div>',
].join("\n");

const FLOAT_TEMPLATE = FLOAT_HEAD
  + '<div data-el="body" class="ai-body">' + FLOAT_BODY + '</div>'
  + FLOAT_GRIP
  + '<style>'
  + '#' + PANEL_ID + '{--ai-accent:#356ae6;--ai-accent-2:#7a4de8;--ai-line:rgba(100,116,139,.22);'
  + '--ai-soft:rgba(100,116,139,.08);--ai-soft-2:rgba(100,116,139,.13);'
  + 'font-family:"Segoe UI","Microsoft YaHei",sans-serif!important;'
  + 'font-size:var(--ai-font-size,12.5px)!important;'
  + 'border-radius:16px!important;border:1px solid var(--ai-line)!important;'
  + 'background:var(--material-background,Canvas)!important;color:var(--fill-primary,CanvasText)!important;'
  + 'box-shadow:0 22px 70px rgba(15,23,42,.28),0 4px 16px rgba(15,23,42,.16)!important;'
  + 'min-width:360px;min-height:300px;pointer-events:auto!important;'
  + '-moz-window-dragging:no-drag!important;isolation:isolate;}'
  + '#' + PANEL_ID + ' *{box-sizing:border-box;-moz-window-dragging:no-drag!important;}'
  + '#' + PANEL_ID + ' .ai-head{display:flex;align-items:center;gap:10px;min-height:44px;'
  + 'padding:8px 10px 8px 14px;cursor:grab;color:#fff;user-select:none;'
  + 'background:linear-gradient(135deg,#234fbe 0%,#356ae6 54%,#7a4de8 100%);'
  + 'border-bottom:1px solid rgba(255,255,255,.18);}'
  + '#' + PANEL_ID + ' .ai-head:active{cursor:grabbing;}'
  + '#' + PANEL_ID + ' .ai-brand{display:flex;align-items:center;gap:7px;font-weight:700;'
  + 'font-size:.96em;letter-spacing:.2px;white-space:nowrap;}'
  + '#' + PANEL_ID + ' .ai-spark{display:inline-flex;align-items:center;justify-content:center;'
  + 'width:22px;height:22px;border-radius:7px;background:rgba(255,255,255,.18);font-size:1.04em;}'
  + '#' + PANEL_ID + ' .ai-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;'
  + 'white-space:nowrap;color:rgba(255,255,255,.82);font-size:.88em;}'
  + '#' + PANEL_ID + ' .ai-window-actions{display:flex;align-items:center;gap:4px;}'
  + '#' + PANEL_ID + ' button{display:inline-flex;align-items:center;justify-content:center;'
  + 'box-sizing:border-box;border:1px solid var(--ai-line);border-radius:8px;'
  + 'background:var(--ai-soft);color:inherit;padding:4px 9px;line-height:1;min-height:28px;'
  + 'font-size:.88em;transition:background .15s,border-color .15s,transform .08s;}'
  + '#' + PANEL_ID + ' button:hover:not(:disabled){background:var(--ai-soft-2);'
  + 'border-color:rgba(53,106,230,.45);}'
  + '#' + PANEL_ID + ' button:active:not(:disabled){transform:translateY(1px);}'
  + '#' + PANEL_ID + ' button:disabled{opacity:.42;cursor:not-allowed;}'
  + '#' + PANEL_ID + ' .ai-head button{width:28px;height:28px;padding:0;border-color:'
  + 'rgba(255,255,255,.18);background:rgba(255,255,255,.12);color:#fff;}'
  + '#' + PANEL_ID + ' .ai-head button:hover{background:rgba(255,255,255,.24);}'
  + '#' + PANEL_ID + ' .ai-sessionsbar{display:flex;align-items:center;gap:5px;padding:6px 9px;'
  + 'cursor:grab;user-select:none;background:var(--ai-soft);border-bottom:1px solid var(--ai-line);}'
  + '#' + PANEL_ID + ' .ai-drag-dots{color:var(--fill-secondary,#64748b);letter-spacing:-2px;'
  + 'font-size:1.2em;padding:0 3px;cursor:grab;}'
  + '#' + PANEL_ID + ' select{flex:1;min-width:90px;height:27px;border:1px solid var(--ai-line);'
  + 'border-radius:8px;background:var(--material-background,Canvas);color:inherit;padding:0 7px;'
  + 'font-size:.88em;}'
  + '#' + PANEL_ID + ' .ai-compact{padding:3px 6px;white-space:nowrap;}'
  + '#' + PANEL_ID + ' .ai-zoom-label{font-size:.8em;color:var(--fill-secondary,#64748b);'
  + 'margin-left:3px;}'
  + '#' + PANEL_ID + ' .ai-body{display:flex;flex-direction:column;gap:10px;padding:11px 12px 12px;'
  + 'flex:1;min-height:0;}'
  + '#' + PANEL_ID + ' .ai-context-bar{display:flex;align-items:center;gap:7px;flex-wrap:wrap;'
  + 'font-size:.88em;color:var(--fill-secondary,#64748b);}'
  + '#' + PANEL_ID + ' .ai-auto-pill{display:inline-flex;align-items:center;gap:5px;padding:4px 9px;'
  + 'border-radius:999px;background:rgba(53,106,230,.12);color:var(--ai-accent);font-weight:600;}'
  + '#' + PANEL_ID + ' .ai-auto-pill:before{content:"✓";font-weight:800;}'
  + '#' + PANEL_ID + ' .ai-bind{display:inline-flex;align-items:center;gap:4px;'
  + 'padding:3px 7px;border-radius:999px;background:var(--ai-soft);}'
  + '#' + PANEL_ID + ' .ai-bind input{accent-color:var(--ai-accent);margin:0;}'
  + '#' + PANEL_ID + ' .ai-hint{font-size:.8em;color:var(--fill-secondary,#64748b);}'
  + '#' + PANEL_ID + ' .ai-context-count{margin-left:auto;font-size:.8em;'
  + 'color:var(--fill-secondary,#64748b);white-space:nowrap;}'
  + '#' + PANEL_ID + ' .ai-chips{display:flex;gap:5px;flex-wrap:wrap;}'
  + '#' + PANEL_ID + ' .ai-chips button{border-radius:999px;background:transparent;'
  + 'border-color:var(--ai-line);font-size:.8em;padding:3px 8px;}'
  + '#' + PANEL_ID + ' .ai-reason{display:none;white-space:pre-wrap;color:var(--fill-secondary,#64748b);'
  + 'font-size:.88em;max-height:100px;overflow:auto;border-left:3px solid rgba(53,106,230,.35);'
  + 'background:var(--ai-soft);padding:6px 9px;border-radius:0 8px 8px 0;}'
  + '#' + PANEL_ID + ' .ai-transcript{flex:1;min-height:140px;overflow:auto;'
  + 'background:var(--ai-soft);'
  + 'background:color-mix(in srgb,var(--material-background,Canvas) 88%,#7c8aa5 12%);'
  + 'border:1px solid var(--ai-line);padding:10px;border-radius:12px;font-size:1em;'
  + 'line-height:1.6;user-select:text;-moz-user-select:text;scrollbar-width:thin;}'
  + '#' + PANEL_ID + ' .ai-message{position:relative;margin:0 0 9px 0;padding:8px 10px;'
  + 'border-radius:12px;white-space:normal;border:1px solid transparent;}'
  + '#' + PANEL_ID + ' .ai-message-user{margin-left:8%;background:rgba(53,106,230,.13);'
  + 'border-color:rgba(53,106,230,.16);border-bottom-right-radius:4px;}'
  + '#' + PANEL_ID + ' .ai-message-ai{margin-right:5%;background:var(--material-background,Canvas);'
  + 'border-color:var(--ai-line);border-bottom-left-radius:4px;}'
  + '#' + PANEL_ID + ' .ai-message-label{font-size:.8em;font-weight:700;letter-spacing:.3px;'
  + 'opacity:.58;margin-bottom:3px;}'
  + '#' + PANEL_ID + ' .ai-message-text{user-select:text;-moz-user-select:text;}'
  + '#' + PANEL_ID + ' .ai-message-text.ai-plain-text{white-space:pre-wrap;}'
  + '#' + PANEL_ID + ' .ai-message-text h1,#' + PANEL_ID + ' .ai-message-text h2,'
  + '#' + PANEL_ID + ' .ai-message-text h3,#' + PANEL_ID + ' .ai-message-text h4{'
  + 'margin:.55em 0 .3em;line-height:1.3;font-weight:700;color:inherit;}'
  + '#' + PANEL_ID + ' .ai-message-text h1{font-size:1.35em;}'
  + '#' + PANEL_ID + ' .ai-message-text h2{font-size:1.2em;}'
  + '#' + PANEL_ID + ' .ai-message-text h3{font-size:1.08em;}'
  + '#' + PANEL_ID + ' .ai-message-text h4{font-size:1em;}'
  + '#' + PANEL_ID + ' .ai-message-text p{margin:.35em 0;}'
  + '#' + PANEL_ID + ' .ai-md-space{height:.42em;}'
  + '#' + PANEL_ID + ' .ai-math-inline{display:inline-block;max-width:100%;'
  + 'vertical-align:middle;overflow-x:auto;overflow-y:hidden;line-height:1.25;}'
  + '#' + PANEL_ID + ' .ai-math-inline .katex{font-size:1.06em;}'
  + '#' + PANEL_ID + ' .ai-math-display{display:block;max-width:100%;'
  + 'overflow-x:auto;overflow-y:hidden;margin:.72em 0;padding:.12em 0;text-align:center;}'
  + '#' + PANEL_ID + ' .ai-math-display .katex-display{margin:.25em 0;}'
  + '#' + PANEL_ID + ' .ai-math-fallback{text-align:left;}'
  + '#' + PANEL_ID + ' .ai-math-fallback code{white-space:pre-wrap;overflow-wrap:anywhere;}'
  + '#' + PANEL_ID + ' .ai-message-text ul,#' + PANEL_ID + ' .ai-message-text ol{'
  + 'margin:.35em 0;padding-left:1.55em;}'
  + '#' + PANEL_ID + ' .ai-message-text li{margin:.18em 0;}'
  + '#' + PANEL_ID + ' .ai-message-text blockquote{margin:.45em 0;padding:5px 9px;'
  + 'border-left:3px solid rgba(53,106,230,.45);background:var(--ai-soft);'
  + 'border-radius:0 7px 7px 0;color:var(--fill-secondary,#64748b);}'
  + '#' + PANEL_ID + ' .ai-message-text code{padding:1px 5px;border-radius:5px;'
  + 'background:var(--ai-soft-2);font-family:Consolas,"Cascadia Mono",monospace;font-size:.92em;}'
  + '#' + PANEL_ID + ' .ai-message-text pre{margin:.5em 0;padding:8px 10px;overflow:auto;'
  + 'border-radius:8px;background:rgba(15,23,42,.08);font-family:Consolas,'
  + '"Cascadia Mono",monospace;font-size:.92em;}'
  + '#' + PANEL_ID + ' .ai-copy-msg{position:absolute;right:6px;top:6px;padding:1px 5px;'
  + 'font-size:.72em;opacity:.58;}'
  + '#' + PANEL_ID + ' .ai-copy-msg:hover{opacity:1;}'
  + '#' + PANEL_ID + ' .ai-composer{display:flex;flex-direction:column;width:100%;'
  + 'border:1px solid var(--ai-line);border-radius:11px;'
  + 'background:var(--material-background,Canvas);overflow:hidden;'
  + 'transition:border-color .15s,box-shadow .15s;}'
  + '#' + PANEL_ID + ' .ai-composer:focus-within{border-color:var(--ai-accent);'
  + 'box-shadow:0 0 0 3px rgba(53,106,230,.13);}'
  + '#' + PANEL_ID + ' .ai-input{width:100%;min-height:74px;max-height:210px;resize:vertical;'
  + 'border:0;border-radius:0;background:transparent;color:inherit;'
  + 'padding:9px 11px;font:inherit;line-height:1.55;outline:none;box-shadow:none;}'
  + '#' + PANEL_ID + ' .ai-input:focus{border:0;box-shadow:none;}'
  + '#' + PANEL_ID + ' .ai-image-preview{display:flex;align-items:center;gap:9px;'
  + 'min-width:0;padding:8px 8px 0;}'
  + '#' + PANEL_ID + ' .ai-image-thumb{display:block;width:72px;height:50px;'
  + 'object-fit:cover;border-radius:8px;border:1px solid var(--ai-line);'
  + 'background:var(--ai-soft);flex:0 0 auto;}'
  + '#' + PANEL_ID + ' .ai-image-info{display:flex;flex-direction:column;gap:2px;'
  + 'min-width:0;flex:1;}'
  + '#' + PANEL_ID + ' .ai-image-name{overflow:hidden;text-overflow:ellipsis;'
  + 'white-space:nowrap;font-size:.88em;font-weight:600;}'
  + '#' + PANEL_ID + ' .ai-image-meta{font-size:.78em;'
  + 'color:var(--fill-secondary,#64748b);}'
  + '#' + PANEL_ID + ' .ai-image-remove{flex:0 0 auto;min-height:26px;padding:0 8px;'
  + 'font-size:.78em;color:#b42318;background:transparent;}'
  + '#' + PANEL_ID + ' .ai-toolbar{display:flex;justify-content:center;align-items:center;'
  + 'gap:5px;flex-wrap:wrap;}'
  + '#' + PANEL_ID + ' .ai-toolbar button{min-height:30px;padding:0 10px;line-height:1;}'
  + '#' + PANEL_ID + ' .ai-toolbar .ai-primary{background:linear-gradient(135deg,'
  + 'var(--ai-accent),var(--ai-accent-2));color:#fff;border:none;font-weight:700;'
  + 'padding:0 16px;}'
  + '#' + PANEL_ID + ' .ai-toolbar .ai-danger{color:#c2410c;}'
  + '#' + PANEL_ID + ' .ai-statusline{display:flex;justify-content:center;align-items:center;'
  + 'min-height:1.35em;padding:0 6px;}'
  + '#' + PANEL_ID + ' .ai-status{font-size:.8em;color:var(--fill-secondary,#64748b);'
  + 'max-width:100%;text-align:center;line-height:1.35;overflow-wrap:anywhere;}'
  + '#' + PANEL_ID + ' [data-el="out"],#' + PANEL_ID + ' [data-el="reason"],'
  + '#' + PANEL_ID + ' [data-el="q"]{cursor:text;}'
  + '#' + PANEL_ID + ' .ai-resize{position:absolute;z-index:5;touch-action:none;}'
  + '#' + PANEL_ID + ' .ai-resize-w{left:0;top:48px;bottom:40px;width:8px;cursor:ew-resize;}'
  + '#' + PANEL_ID + ' .ai-resize-e{right:0;top:48px;bottom:40px;width:8px;cursor:ew-resize;}'
  + '#' + PANEL_ID + ' .ai-resize-s{left:14px;right:14px;bottom:0;height:8px;cursor:ns-resize;}'
  + '#' + PANEL_ID + ' .ai-resize-sw{left:0;bottom:0;width:24px;height:24px;cursor:nesw-resize;}'
  + '#' + PANEL_ID + ' .ai-resize-sw:after{content:"";position:absolute;left:4px;bottom:4px;'
  + 'width:10px;height:10px;border-left:2px solid var(--fill-secondary,#64748b);'
  + 'border-bottom:2px solid var(--fill-secondary,#64748b);border-radius:0 0 0 2px;opacity:.65;}'
  + '#' + PANEL_ID + ' .ai-resize-se{right:0;bottom:0;width:24px;height:24px;cursor:nwse-resize;}'
  + '#' + PANEL_ID + ' .ai-resize-se:after{content:"";position:absolute;right:4px;bottom:4px;'
  + 'width:10px;height:10px;border-right:2px solid var(--fill-secondary,#64748b);'
  + 'border-bottom:2px solid var(--fill-secondary,#64748b);border-radius:0 0 2px 0;opacity:.65;}'
  + '#' + PANEL_ID + ' .ai-resize:hover{background:rgba(53,106,230,.10);}'
  + '#' + PANEL_ID + '.ai-collapsed{min-width:0!important;min-height:0!important;'
  + 'border-radius:12px!important;box-shadow:0 8px 26px rgba(15,23,42,.24)!important;}'
  + '#' + PANEL_ID + '.ai-collapsed .ai-head{min-height:0;height:100%;'
  + 'padding:0 4px;gap:4px;}'
  + '#' + PANEL_ID + '.ai-collapsed .ai-brand-text,'
  + '#' + PANEL_ID + '.ai-collapsed .ai-title,'
  + '#' + PANEL_ID + '.ai-collapsed [data-el="settings"],'
  + '#' + PANEL_ID + '.ai-collapsed [data-el="diag"]{display:none!important;}'
  + '#' + PANEL_ID + '.ai-collapsed .ai-head button{width:26px;height:26px;font-size:.96em;}'
  + '#' + PANEL_ID + '.ai-collapsed .ai-spark{width:22px;height:22px;font-size:1.04em;}'
  + '</style>';

function fref(panel, name) {
  return panel.querySelector('[data-el="' + name + '"]');
}

/** Copy text to the clipboard (the chrome window's own copy command only
 * handles editable fields, so selections in a plain div need this). */
function copyText(text) {
  const value = String(text === undefined ? "" : text);
  try {
    // Services.clipboard.setString was removed in Gecko 140; the clipboard
    // helper is the supported way to copy text from chrome code.
    const helper = Components.classes["@mozilla.org/widget/clipboardhelper;1"]
      .getService(Components.interfaces.nsIClipboardHelper);
    helper.copyString(value);
    return true;
  }
  catch (e) {
    recordError("copyText", e);
    try {
      const transferable = Components.classes["@mozilla.org/widget/transferable;1"]
        .createInstance(Components.interfaces.nsITransferable);
      transferable.init(null);
      const wrapper = Components.classes["@mozilla.org/supports-string;1"]
        .createInstance(Components.interfaces.nsISupportsString);
      wrapper.data = value;
      transferable.setTransferData("text/unicode", wrapper);
      Services.clipboard.setData(transferable,
        Components.interfaces.nsIClipboard.kGlobalClipboard);
      return true;
    }
    catch (e2) {
      recordError("copyText.fallback", e2);
      return false;
    }
  }
}

/** Whole-panel text scaling, remembered between sessions (stored as an
 * integer percentage because Zotero prefs reject non-integer numbers). */
function panelZoom() {
  const percent = parseInt(prefGet("floatZoomPercent", 100), 10);
  const value = (isNaN(percent) ? 100 : percent) / 100;
  return Math.min(2.5, Math.max(0.6, value));
}

function applyZoom(panel) {
  const zoom = panelZoom();
  // Scale text, not the whole panel. The window keeps stable screen
  // coordinates while A-/A+ and Ctrl+wheel change readability.
  panel.style.setProperty("--ai-font-size", (12.5 * zoom).toFixed(2) + "px");
  const label = fref(panel, "zoomLabel");
  if (label) {
    label.textContent = Math.round(zoom * 100) + "%";
  }
}

function stepZoom(panel, delta) {
  const next = Math.min(2.5, Math.max(0.6, Math.round((panelZoom() + delta) * 20) / 20));
  prefSet("floatZoomPercent", Math.round(next * 100));
  applyZoom(panel);
  const session = panelSession(panel);
  session.status = "字号 " + Math.round(next * 100) + "%";
  renderFloat(panel);
}

function panelSession(panel) {
  let session = sessionById(panel.__sessionId);
  if (!session) {
    session = activeSession();
    panel.__sessionId = session.id;
  }
  return session;
}

function sessionTargetItem(session, win) {
  return sessionTargetItems(session, win)[0] || null;
}

/** The papers a question should cover: a pinned set, else what you are reading. */
function sessionTargetItems(session, win) {
  const lib = Zotero.Libraries.userLibraryID;
  const byKey = (key) => Zotero.Items.getByLibraryAndKey(lib, key);
  if (session && Array.isArray(session.groupKeys) && session.groupKeys.length) {
    const items = session.groupKeys.map(byKey).filter(Boolean);
    if (items.length) {
      return items;
    }
  }
  if (session && session.itemKey) {
    const item = byKey(session.itemKey);
    if (item) {
      return [item];
    }
  }
  return readingTargets(win);
}

function sessionTargetLabel(session, win) {
  return sessionTargetDescription(session, win).label;
}

function sessionTargetDescription(session, win) {
  const group = session && Array.isArray(session.groupKeys) && session.groupKeys.length
    ? session.groupKeys.map((key) => Zotero.Items.getByLibraryAndKey(
      Zotero.Libraries.userLibraryID, key)).filter(Boolean)
    : [];
  if (group.length) {
    const details = group.map((item) => itemTargetDescription(item, 36));
    return {
      label: "📌 " + group.length + " 篇：" + details[0].compact + " 等",
      full: "已绑定 " + group.length + " 篇文献：\n"
        + details.map((entry, index) => (index + 1) + ". " + entry.full).join("\n"),
    };
  }
  const bound = session && session.itemKey
    ? Zotero.Items.getByLibraryAndKey(Zotero.Libraries.userLibraryID, session.itemKey)
    : null;
  if (bound) {
    const detail = itemTargetDescription(bound, 52);
    return {
      label: "📌 " + detail.compact,
      full: "已绑定：" + detail.full,
    };
  }
  return targetDescription(win);
}

var pluginRootURI = "";
let katexRenderer = null;
let katexLoadAttempted = false;

function loadKatexRenderer() {
  if (katexLoadAttempted) {
    return katexRenderer;
  }
  katexLoadAttempted = true;
  if (!pluginRootURI || typeof Services === "undefined"
    || !Services.scriptloader) {
    return null;
  }
  try {
    const scope = {};
    Services.scriptloader.loadSubScript(
      pluginRootURI + "chrome/content/vendor/katex/katex.min.js",
      scope,
      "UTF-8"
    );
    katexRenderer = scope.katex || null;
    if (!katexRenderer) {
      recordError("loadKatexRenderer", new Error("KaTeX did not expose an API"));
    }
  }
  catch (e) {
    recordError("loadKatexRenderer", e);
  }
  return katexRenderer;
}

function isEscapedAt(text, index) {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    slashes++;
  }
  return slashes % 2 === 1;
}

function findUnescapedSequence(text, sequence, from) {
  let index = text.indexOf(sequence, from);
  while (index >= 0) {
    if (!isEscapedAt(text, index)) {
      return index;
    }
    index = text.indexOf(sequence, index + sequence.length);
  }
  return -1;
}

function findClosingDollar(text, from) {
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\n" || text[i] === "`") {
      return -1;
    }
    if (text[i] !== "$" || isEscapedAt(text, i)) {
      continue;
    }
    if (text[i + 1] === "$") {
      i++;
      continue;
    }
    return i;
  }
  return -1;
}

function fencedCodeRanges(text) {
  const ranges = [];
  const fence = /^[ \t]*```[^\r\n]*$/gm;
  let opening = -1;
  let match;
  while ((match = fence.exec(text))) {
    if (opening < 0) {
      opening = match.index;
    }
    else {
      ranges.push([opening, match.index + match[0].length]);
      opening = -1;
    }
  }
  if (opening >= 0) {
    ranges.push([opening, text.length]);
  }
  return ranges;
}

function renderMathFragment(tex, displayMode) {
  const source = String(tex || "").trim();
  const kind = displayMode ? "ai-math-display" : "ai-math-inline";
  const renderer = katexRenderer || loadKatexRenderer();
  if (renderer && typeof renderer.renderToString === "function" && source) {
    try {
      const rendered = renderer.renderToString(source, {
        displayMode: !!displayMode,
        output: "mathml",
        throwOnError: false,
        strict: "ignore",
        trust: false,
      });
      return '<span class="' + kind + '">' + rendered + "</span>";
    }
    catch (e) {
      recordError("renderMathFragment", e);
    }
  }
  return '<span class="' + kind + ' ai-math-fallback">'
    + "<code>" + escapeHTML(source) + "</code></span>";
}

/**
 * Protect formulas before Markdown parsing, so TeX commands such as \\frac,
 * subscripts and asterisks are never interpreted as Markdown.
 */
function maskMathExpressions(text) {
  const source = String(text || "");
  const tokens = [];
  const ranges = fencedCodeRanges(source);
  let rangeIndex = 0;
  let out = "";
  let i = 0;

  const addMath = (tex, displayMode, end) => {
    const index = tokens.push(renderMathFragment(tex, displayMode)) - 1;
    out += "\u0002MATH" + index + "\u0002";
    i = end;
  };

  while (i < source.length) {
    while (rangeIndex < ranges.length && i >= ranges[rangeIndex][1]) {
      rangeIndex++;
    }
    if (rangeIndex < ranges.length && i >= ranges[rangeIndex][0]
      && i < ranges[rangeIndex][1]) {
      const end = ranges[rangeIndex][1];
      out += source.slice(i, end);
      i = end;
      continue;
    }

    if (source[i] === "`" && !isEscapedAt(source, i)) {
      const lineEnd = source.indexOf("\n", i);
      const limit = lineEnd < 0 ? source.length : lineEnd;
      const close = source.indexOf("`", i + 1);
      if (close >= 0 && close < limit) {
        out += source.slice(i, close + 1);
        i = close + 1;
        continue;
      }
    }

    if (source[i] === "\\" && !isEscapedAt(source, i)) {
      const environment = source.slice(i).match(/^\\begin\{([A-Za-z*]+)\}/);
      if (environment && /^(?:equation|align|aligned|gather|gathered|multline|eqnarray|displaymath)$/i
        .test(environment[1])) {
        const endToken = "\\end{" + environment[1] + "}";
        const close = findUnescapedSequence(
          source, endToken, i + environment[0].length);
        if (close >= 0) {
          addMath(source.slice(i, close + endToken.length), true,
            close + endToken.length);
          continue;
        }
      }
    }

    if (source.startsWith("$$", i) && !isEscapedAt(source, i)) {
      const close = findUnescapedSequence(source, "$$", i + 2);
      if (close >= 0) {
        addMath(source.slice(i + 2, close), true, close + 2);
        continue;
      }
    }
    if (source.startsWith("\\[", i) && !isEscapedAt(source, i)) {
      const close = findUnescapedSequence(source, "\\]", i + 2);
      if (close >= 0) {
        addMath(source.slice(i + 2, close), true, close + 2);
        continue;
      }
    }
    if (source.startsWith("\\(", i) && !isEscapedAt(source, i)) {
      const close = findUnescapedSequence(source, "\\)", i + 2);
      if (close >= 0) {
        addMath(source.slice(i + 2, close), false, close + 2);
        continue;
      }
    }
    if (source[i] === "$" && !isEscapedAt(source, i)
      && source[i + 1] && !/\s/.test(source[i + 1])
      && source[i + 1] !== "$") {
      const close = findClosingDollar(source, i + 1);
      if (close > i + 1) {
        const tex = source.slice(i + 1, close);
        const following = source[close + 1] || "";
        if (!/\s$/.test(tex) && !tex.includes("\n") && !/^\d/.test(following)) {
          addMath(tex, false, close + 1);
          continue;
        }
      }
    }

    out += source[i];
    i++;
  }
  return { text: out, tokens };
}

function restoreMathExpressions(html, tokens) {
  return String(html).replace(/\u0002MATH(\d+)\u0002/g, (match, index) => {
    return tokens[Number(index)] || "";
  });
}

function markdownInline(text) {
  const codeTokens = [];
  let out = String(text || "").replace(/`([^`\n]+)`/g, (match, code) => {
    const index = codeTokens.push("<code>" + code + "</code>") - 1;
    return "\u0001CODE" + index + "\u0001";
  });
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  out = out.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?，。；：])/g,
    "$1<em>$2</em>");
  out = out.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,!?，。；：])/g,
    "$1<em>$2</em>");
  out = out.replace(/\u0001CODE(\d+)\u0001/g,
    (match, index) => codeTokens[Number(index)] || "");
  return out;
}

/**
 * Safe Markdown subset for assistant answers. The input is HTML-escaped before
 * any markup is inserted, so model output cannot inject arbitrary HTML.
 */
function markdownToHTML(text) {
  const masked = maskMathExpressions(text);
  const lines = escapeHTML(masked.text).split(/\r?\n/);
  const html = [];
  let list = "";
  let inFence = false;
  let fenceLanguage = "";
  let fenceLines = [];

  const closeList = () => {
    if (list) {
      html.push("</" + list + ">");
      list = "";
    }
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      closeList();
      if (inFence) {
        if (/^(?:math|latex|tex)$/i.test(fenceLanguage)) {
          html.push(renderMathFragment(fenceLines.join("\n"), true));
        }
        else {
          html.push("<pre><code>" + fenceLines.join("\n") + "</code></pre>");
        }
        fenceLines = [];
      }
      else {
        const language = line.match(/^\s*```\s*([A-Za-z0-9_-]+)?/);
        fenceLanguage = language && language[1] ? language[1] : "";
      }
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      fenceLines.push(line);
      continue;
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      html.push("<h" + level + ">" + markdownInline(heading[2])
        + "</h" + level + ">");
      continue;
    }
    const quote = line.match(/^\s*(?:>|&gt;)\s?(.*)$/);
    if (quote) {
      closeList();
      html.push("<blockquote>" + markdownInline(quote[1]) + "</blockquote>");
      continue;
    }
    const bullet = line.match(/^\s*[-*+]\s+(.+)$/);
    if (bullet) {
      if (list !== "ul") {
        closeList();
        html.push("<ul>");
        list = "ul";
      }
      html.push("<li>" + markdownInline(bullet[1]) + "</li>");
      continue;
    }
    const numbered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (numbered) {
      if (list !== "ol") {
        closeList();
        html.push("<ol>");
        list = "ol";
      }
      html.push("<li>" + markdownInline(numbered[1]) + "</li>");
      continue;
    }
    closeList();
    if (!line.trim()) {
      html.push('<div class="ai-md-space"></div>');
    }
    else {
      html.push("<p>" + markdownInline(line) + "</p>");
    }
  }
  closeList();
  if (inFence) {
    if (/^(?:math|latex|tex)$/i.test(fenceLanguage)) {
      html.push(renderMathFragment(fenceLines.join("\n"), true));
    }
    else {
      html.push("<pre><code>" + fenceLines.join("\n") + "</code></pre>");
    }
  }
  return restoreMathExpressions(html.join(""), masked.tokens);
}

function transcriptHTML(session) {
  const blocks = [];
  const block = (label, text, mine, index) => {
    if (!text) {
      return;
    }
    const copy = index === undefined ? ""
      : '<button class="ai-copy-msg" data-copy="' + index
        + '" title="复制这段回答">复制</button>';
    const bodyClass = mine ? "ai-plain-text" : "ai-markdown-text";
    blocks.push('<div class="ai-message ' + (mine ? "ai-message-user" : "ai-message-ai") + '">'
      + copy
      + '<div class="ai-message-label">' + label + '</div>'
      + '<div class="ai-message-text ' + bodyClass + '">'
      + (mine ? escapeHTML(text) : markdownToHTML(text)) + '</div></div>');
  };
  session.messages.forEach((message, index) => {
    if (message.role === "system") {
      return;
    }
    if (message.role === "user") {
      block("你", message.content, true);
    }
    else if (message.role === "assistant") {
      block("助手", message.content, false, index);
    }
  });
  if (session.liveQuestion) {
    block("你", session.liveQuestion, true);
  }
  // While a question is in flight the answer is shown live; once it finishes it
  // is part of session.messages, so it must not be rendered twice.
  if (session.liveQuestion && session.answer) {
    blocks.push('<div class="ai-message ai-message-ai">'
      + '<div class="ai-message-label">AI</div>'
      + '<div class="ai-message-text ai-markdown-text">'
      + '<div data-el="live">' + markdownToHTML(session.answer)
      + '</div></div></div>');
  }
  return blocks.join("");
}

function renderTranscript(panel) {
  const session = panelSession(panel);
  const out = fref(panel, "out");
  if (!out) {
    return;
  }
  // Keep the reader's position if they scrolled up to re-read something.
  const previousTop = out.scrollTop;
  const wasAtBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  setHTML(out, transcriptHTML(session));
  if (session.followBottom !== false && wasAtBottom) {
    out.scrollTop = out.scrollHeight;
  }
  else {
    out.scrollTop = previousTop;
  }
  updateScrollHint(panel);
}

/** Show the "back to newest" button only when the user scrolled up. */
function updateScrollHint(panel) {
  const session = panelSession(panel);
  const out = fref(panel, "out");
  const hint = fref(panel, "to-bottom");
  if (!out || !hint) {
    return;
  }
  const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  session.followBottom = atBottom;
  hint.style.display = atBottom ? "none" : "inline-block";
}

function renderSessionBar(panel) {
  const select = fref(panel, "sessions");
  if (!select) {
    return;
  }
  select.replaceChildren();
  const doc = panel.ownerDocument;
  for (const session of sessions) {
    const option = doc.createElementNS("http://www.w3.org/1999/xhtml", "option");
    option.setAttribute("value", session.id);
    option.textContent = session.name;
    select.appendChild(option);
  }
  select.value = panel.__sessionId;
}

function renderFloat(panel) {
  const session = panelSession(panel);
  const win = panel.ownerDocument.defaultView;
  const body = fref(panel, "body");
  const sessionsBar = fref(panel, "sessionsbar");
  const collapsed = !!session.collapsed;
  if (body) {
    body.style.display = collapsed ? "none" : "flex";
  }
  for (const handle of panel.querySelectorAll("[data-resize-handle]")) {
    handle.style.display = collapsed ? "none" : "block";
  }
  // Hide the conversation bar as well, so collapsing really leaves one row.
  if (sessionsBar) {
    sessionsBar.style.display = collapsed ? "none" : "flex";
  }
  panel.classList.toggle("ai-collapsed", collapsed);
  if (collapsed) {
    if (!panel.__expandedBounds) {
      panel.__expandedBounds = {
        left: parseFloat(panel.style.left) || panel.offsetLeft,
        top: parseFloat(panel.style.top) || panel.offsetTop,
        width: parseFloat(panel.style.width) || panel.offsetWidth,
        height: parseFloat(panel.style.height) || panel.offsetHeight,
      };
    }
    panel.style.width = "136px";
    panel.style.height = "40px";
    panel.style.minWidth = "0";
    panel.style.minHeight = "0";
  }
  else if (panel.__expandedBounds) {
    const bounds = panel.__expandedBounds;
    panel.style.left = bounds.left + "px";
    panel.style.top = bounds.top + "px";
    panel.style.width = bounds.width + "px";
    panel.style.height = bounds.height + "px";
    panel.style.minWidth = "";
    panel.style.minHeight = "";
    panel.__expandedBounds = null;
  }
  const collapse = fref(panel, "collapse");
  if (collapse) {
    collapse.textContent = session.collapsed ? "▢" : "—";
    collapse.title = session.collapsed ? "展开窗口" : "最小化为小条";
  }
  if (session.showSettings || session.showDiagnostics) {
    return;
  }
  renderSessionBar(panel);
  const title = fref(panel, "title");
  if (title) {
    const target = sessionTargetDescription(session, win);
    title.textContent = target.label;
    title.title = target.full;
  }
  const bind = fref(panel, "bind");
  const ftHint = fref(panel, "ftHint");
  const activeAttachment = activeReaderAttachment();
  if (ftHint) {
    const targets = sessionTargetItems(session, win);
    if (targets.length === 1) {
      const activePDF = preferredPDF(targets[0], activeAttachment);
      const info = fullTextAvailable(targets[0], activePDF);
      // Show whether the full text can actually be sent.
      ftHint.textContent = info.available
        ? ("（当前 PDF：" + info.attachmentTitle + " · 全文 "
          + Math.round(info.chars / 1024) + " KB）")
        : (info.reason === "no-pdf" ? "（没有 PDF 附件）" : "（PDF 未建索引）");
    }
    else {
      ftHint.textContent = targets.length ? "（多篇按篇分配）" : "";
    }
  }
  if (bind) {
    bind.checked = !!session.itemKey
      || (Array.isArray(session.groupKeys) && session.groupKeys.length > 0);
  }
  const targetMode = fref(panel, "targetMode");
  if (targetMode) {
    const pinned = !!session.itemKey
      || (Array.isArray(session.groupKeys) && session.groupKeys.length > 0);
    targetMode.textContent = pinned
      ? "已手动绑定，不随阅读切换"
      : (activeAttachment
        ? ("实时跟随 · " + String(activeAttachment.getField("title") || "PDF").slice(0, 30))
        : "实时跟随活动 PDF 或选中条目");
  }
  renderImagePreview(panel, session);
  const reason = fref(panel, "reason");
  if (reason) {
    reason.style.display = session.reasoning ? "block" : "none";
    reason.textContent = session.reasoning;
  }
  const send = fref(panel, "send");
  if (send) {
    send.disabled = session.busy;
  }
  const stop = fref(panel, "stop");
  if (stop) {
    stop.disabled = !session.busy;
  }
  const status = fref(panel, "status");
  if (status) {
    status.textContent = session.status;
  }
  renderTranscript(panel);
}

function streamInto(panel, text) {
  const session = panelSession(panel);
  const live = panel.querySelector('[data-el="live"]');
  if (live) {
    live.innerHTML = markdownToHTML(session.answer);
    const out = fref(panel, "out");
    // Only follow the newest text while the user is already at the bottom;
    // scrolling up during generation must not be yanked back down.
    if (out && session.followBottom !== false) {
      out.scrollTop = out.scrollHeight;
    }
  }
  else {
    renderTranscript(panel);
  }
}

async function askFloat(panel) {
  const win = panel.ownerDocument.defaultView;
  const activeAttachment = activeReaderAttachment();
  let session = panelSession(panel);
  // Reading a different paper? Switch to that paper's own conversation, unless
  // the current one is explicitly pinned.
  const current = readingTargets(win);
  const pinned = !!session.itemKey
    || (Array.isArray(session.groupKeys) && session.groupKeys.length > 0);
  if (!pinned && current.length === 1
    && (!session.autoItemKey || session.autoItemKey !== current[0].key)) {
    session = sessionForItem(current[0]);
    activeSessionId = session.id;
    panel.__sessionId = session.id;
    renderFloat(panel);
  }
  const items = sessionTargetItems(session, win);
  const input = fref(panel, "q");
  const question = input.value.trim();
  if (!question || session.busy) {
    if (!question) {
      session.status = "先写点问题吧";
      renderFloat(panel);
    }
    return;
  }
  input.value = "";
  session.liveQuestion = question;
  session.answer = "";
  session.reasoning = "";
  // A new question is the one moment where jumping to the newest text is right.
  session.followBottom = true;
  renderTranscript(panel);
  runAsk({
    session,
    items,
    question,
    activeAttachment,
    refs: { ctx: fref(panel, "ctx") },
    onToken: () => streamInto(panel, ""),
    onThink: () => {
      const reason = fref(panel, "reason");
      if (reason) {
        reason.style.display = "block";
        reason.textContent = session.reasoning;
      }
    },
    onDone: () => {
      session.liveQuestion = "";
      session.updatedAt = Date.now();
      saveHistory();
      renderFloat(panel);
    },
    render: () => renderFloat(panel),
  });
}

function installPasteImageHandler(input, session, render) {
  if (!input) {
    return;
  }
  const getSession = typeof session === "function" ? session : () => session;
  input.addEventListener("paste", async (event) => {
    const data = event.clipboardData;
    const hasImage = !!(data && (
      (data.items && Array.from(data.items).some((item) =>
        item.kind === "file"
        && String(item.type || "").toLowerCase().startsWith("image/")))
      || (data.files && data.files.length
        && String(data.files[0].type || "").toLowerCase().startsWith("image/"))
    ));
    if (!hasImage) {
      return;
    }
    event.preventDefault();
    const image = await imageFromPasteEvent(event);
    const current = getSession();
    if (!current) {
      return;
    }
    if (!image) {
      current.status = "粘贴图片读取失败，请重新复制后粘贴";
    }
    else {
      current.image = image;
      current.status = "已粘贴 " + (image.name || "图片") + "；发送时会读取";
    }
    render();
  });
}

function wireFloatBody(panel) {
  const win = panel.ownerDocument.defaultView;

  fref(panel, "imgClear").addEventListener("click", () => {
    const session = panelSession(panel);
    session.image = null;
    session.status = "已清除粘贴图片";
    renderFloat(panel);
  });
  installPasteImageHandler(fref(panel, "q"), () => panelSession(panel),
    () => renderFloat(panel));
  fref(panel, "bind").addEventListener("change", (e) => {
    const session = panelSession(panel);
    if (e.target.checked) {
      const items = readingTargets(win);
      if (!items.length) {
        e.target.checked = false;
        session.status = "当前没有可绑定的文献（先选中一条或打开 PDF）";
        renderFloat(panel);
        return;
      }
      if (items.length > 1) {
        session.groupKeys = items.map((item) => item.key);
        session.itemKey = "";
        session.status = "已绑定这 " + items.length + " 篇文献（以后一直问这几篇）";
      }
      else {
        session.itemKey = items[0].key;
        session.groupKeys = [];
        session.autoItemKey = session.autoItemKey || items[0].key;
        session.status = "已绑定到这篇文献（以后一直问这篇）";
      }
    }
    else {
      session.itemKey = "";
      session.groupKeys = [];
      session.status = "已改为跟随你正在读的那篇";
    }
    saveHistory();
    renderFloat(panel);
  });
  fref(panel, "send").addEventListener("click", () => askFloat(panel));
  fref(panel, "stop").addEventListener("click", () => {
    const session = panelSession(panel);
    if (session.abort) {
      session.abort.abort();
    }
  });
  fref(panel, "save").addEventListener("click", async () => {
    const session = panelSession(panel);
    await saveNoteFor(sessionTargetItems(session, win), session, (status) => {
      session.status = status;
    });
    renderFloat(panel);
  });
  fref(panel, "copy").addEventListener("click", () => {
    const session = panelSession(panel);
    const last = session.messages.filter((m) => m.role === "assistant").pop();
    const text = last ? last.content : session.answer;
    session.status = copyText(text) ? "已复制最后一条回答" : "复制失败";
    renderFloat(panel);
  });
  fref(panel, "copy-all").addEventListener("click", () => {
    const session = panelSession(panel);
    const lines = [];
    for (const message of session.messages) {
      if (message.role === "system") {
        continue;
      }
      lines.push((message.role === "user" ? "你：" : "助手：") + message.content);
      lines.push("");
    }
    const text = lines.join("\n").trim() || session.answer;
    session.status = copyText(text) ? "已复制整个对话" : "复制失败";
    renderFloat(panel);
  });
  // 选中片段后 Ctrl+C 也要能用（chrome 窗口默认只复制输入框内容）
  fref(panel, "out").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "c") {
      const win = panel.ownerDocument.defaultView;
      const selection = win.getSelection ? String(win.getSelection()) : "";
      if (selection) {
        const session = panelSession(panel);
        e.preventDefault();
        session.status = copyText(selection) ? "已复制选中的文字" : "复制失败";
        renderFloat(panel);
      }
    }
  });
  // 点某段回答右上角的「复制」
  fref(panel, "out").addEventListener("click", (e) => {
    const target = e.target;
    const index = target && target.getAttribute ? target.getAttribute("data-copy") : null;
    if (index === null || index === undefined) {
      return;
    }
    const session = panelSession(panel);
    const message = session.messages[Number(index)];
    if (message) {
      session.status = copyText(message.content) ? "已复制这段回答" : "复制失败";
      renderFloat(panel);
    }
  });
  // 用户往上翻时不要把他拽回底部
  fref(panel, "out").addEventListener("scroll", () => {
    updateScrollHint(panel);
  });
  fref(panel, "to-bottom").addEventListener("click", () => {
    const session = panelSession(panel);
    const out = fref(panel, "out");
    session.followBottom = true;
    if (out) {
      out.scrollTop = out.scrollHeight;
    }
    updateScrollHint(panel);
  });
  // 滚轮/键盘也能滚动，交回给浏览器即可；这里只是在滚动时更新提示
  fref(panel, "out").addEventListener("wheel", () => {
    setTimeout(() => updateScrollHint(panel), 60);
  });
  fref(panel, "zoom-out").addEventListener("click", () => stepZoom(panel, -0.1));
  fref(panel, "zoom-in").addEventListener("click", () => stepZoom(panel, 0.1));
  fref(panel, "zoom-reset").addEventListener("click", () => {
    const session = panelSession(panel);
    prefSet("floatZoomPercent", 100);
    applyZoom(panel);
    session.status = "字号恢复 100%";
    renderFloat(panel);
  });
  fref(panel, "clear").addEventListener("click", () => {
    const session = panelSession(panel);
    if (!Services.prompt.confirm(win, "清空当前对话",
      "确定清空对话「" + session.name + "」吗？\n\n"
      + "全部聊天消息、当前回答和待发送图片都会被删除，"
      + "但对话本身及文献绑定会保留。\n\n"
      + (session.busy ? "当前回答仍在生成，确认后会先停止请求。\n\n" : "")
      + "此操作无法撤销。")) {
      return;
    }
    session.runEpoch = (session.runEpoch || 0) + 1;
    if (session.abort) {
      session.abort.abort();
    }
    session.busy = false;
    session.abort = null;
    session.messages = [];
    session.draft = "";
    session.answer = "";
    session.reasoning = "";
    session.liveQuestion = "";
    session.image = null;
    session.followBottom = true;
    session.status = "本对话已清空（对话本身还在）";
    session.updatedAt = Date.now();
    const input = fref(panel, "q");
    if (input) {
      input.value = "";
    }
    saveHistory();
    renderFloat(panel);
  });
  fref(panel, "q").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      askFloat(panel);
    }
  });

  const doc = panel.ownerDocument;
  const chips = fref(panel, "chips");
  for (const preset of PRESETS) {
    const label = preset[0];
    const prompt = preset[1];
    const appendToExisting = preset[2] === true;
    const button = xhtml(doc, "button");
    button.textContent = label;
    button.style.fontSize = "11px";
    button.addEventListener("click", () => {
      const input = fref(panel, "q");
      const existing = input.value.trim();
      // 例如「生词音标」：如果输入框里已经有划词带过来的句子，就追加而不是覆盖
      input.value = (appendToExisting && existing)
        ? (existing + "\n\n" + prompt)
        : prompt;
      askFloat(panel);
    });
    chips.appendChild(button);
  }
  renderFloat(panel);
}

/** Swap the panel body between conversation and settings / diagnostics. */
function mountFloatBody(panel) {
  setHTML(fref(panel, "body"), FLOAT_BODY);
  wireFloatBody(panel);
}

function wireFloatHead(panel) {
  fref(panel, "sessions").addEventListener("change", (e) => {
    panel.__sessionId = e.target.value;
    activeSessionId = e.target.value;
    saveHistory();
    renderFloat(panel);
  });
  fref(panel, "session-new").addEventListener("click", () => {
    const session = createSession();
    panel.__sessionId = session.id;
    mountFloatBody(panel);
  });
  fref(panel, "session-rename").addEventListener("click", () => {
    const session = panelSession(panel);
    const win = panel.ownerDocument.defaultView;
    const name = Services.prompt.prompt(win, "重命名对话", "对话名称：", session.name);
    if (name && name.trim()) {
      session.name = name.trim();
      saveHistory();
      renderFloat(panel);
    }
  });
  fref(panel, "session-delete").addEventListener("click", () => {
    const session = panelSession(panel);
    const win = panel.ownerDocument.defaultView;
    if (sessions.length <= 1) {
      session.status = "至少保留一个对话";
      renderFloat(panel);
      return;
    }
    if (!Services.prompt.confirm(win, "删除对话", "确定删除「" + session.name + "」？记录无法恢复。")) {
      return;
    }
    deleteSession(session.id);
    if (!panel.__sessionId || !sessionById(panel.__sessionId)) {
      panel.__sessionId = activeSession().id;
    }
    mountFloatBody(panel);
  });
  fref(panel, "settings").addEventListener("click", () => {
    panelSession(panel).showSettings = true;
    mountSettings(fref(panel, "body"), panelSession(panel), () => mountFloatBody(panel));
  });
  fref(panel, "diag").addEventListener("click", () => {
    panelSession(panel).showDiagnostics = true;
    renderDiagnostics(fref(panel, "body"), panelSession(panel), () => mountFloatBody(panel));
  });
  fref(panel, "collapse").addEventListener("click", () => {
    try {
      const session = panelSession(panel);
      session.collapsed = !session.collapsed;
      renderFloat(panel);
    }
    catch (e) {
      recordError("collapse", e);
      // Hard fallback: collapse must always do something.
      const body = fref(panel, "body");
      if (body) {
        body.style.display = body.style.display === "none" ? "flex" : "none";
      }
    }
  });
  fref(panel, "close").addEventListener("click", () => {
    try {
      prefSet("panelOpen", false);
    }
    catch (e) {
    }
    panel.remove();
  });
}

function createInteractionShield(win, cursor, kind) {
  const shield = win.document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  shield.setAttribute("data-zotero-llm-assistant-" + kind + "-shield", "1");
  shield.setAttribute("style", "position:fixed;inset:0;z-index:2147483646;"
    + "cursor:" + cursor + ";background:transparent;"
    + "-moz-window-dragging:no-drag;touch-action:none;");
  win.document.documentElement.appendChild(shield);
  return shield;
}

function makeDraggable(panel, handle, win) {
  let startX = 0;
  let startY = 0;
  let startLeft = 0;
  let startTop = 0;
  let visualWidth = 0;
  let visualHeight = 0;
  let finalLeft = 0;
  let finalTop = 0;
  let pointerId = null;
  let dragging = false;
  let shield = null;

  const onMove = (e) => {
    if (!dragging || (pointerId !== null && e.pointerId !== pointerId)) {
      return;
    }
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    const left = Math.max(0, Math.min(startLeft + dx,
      Math.max(0, win.innerWidth - visualWidth)));
    const top = Math.max(0, Math.min(startTop + dy,
      Math.max(0, win.innerHeight - visualHeight)));
    finalLeft = left;
    finalTop = top;
    // Compositor-backed translation remains smooth even when pointermove
    // events arrive in large, fast bursts.
    panel.style.transform = "translate3d(" + (left - startLeft) + "px,"
      + (top - startTop) + "px,0)";
    e.preventDefault();
  };
  const onUp = () => {
    if (!dragging) {
      return;
    }
    dragging = false;
    win.removeEventListener("pointermove", onMove, true);
    win.removeEventListener("pointerup", onUp, true);
    win.removeEventListener("pointercancel", onUp, true);
    win.removeEventListener("blur", onUp, true);
    if (shield && shield.parentNode) {
      shield.remove();
    }
    shield = null;
    if (pointerId !== null && handle.hasPointerCapture
      && handle.hasPointerCapture(pointerId)) {
      try {
        handle.releasePointerCapture(pointerId);
      }
      catch (e) {
      }
    }
    pointerId = null;
    handle.style.cursor = "grab";
    panel.style.transform = "none";
    panel.style.left = finalLeft + "px";
    panel.style.top = finalTop + "px";
    panel.style.willChange = "";
    prefSet("floatLeft", finalLeft);
    prefSet("floatTop", finalTop);
  };
  // Only the header and the explicit conversation-bar grip move the panel.
  // Restricting the drag area prevents accidental movement when the pointer
  // starts in the transcript or outside the panel.
  const ignoreSelector = "button,select,input,textarea,a,option,label";
  const start = (e) => {
    if (e.button !== 0) {
      return;
    }
    const target = e.target;
    if (target && target.closest && target.closest(ignoreSelector)) {
      return;
    }
    startX = e.clientX;
    startY = e.clientY;
    pointerId = e.pointerId;
    const rect = panel.getBoundingClientRect();
    visualWidth = rect.width;
    visualHeight = rect.height;
    startLeft = parseFloat(panel.style.left) || panel.offsetLeft;
    startTop = parseFloat(panel.style.top) || panel.offsetTop;
    finalLeft = startLeft;
    finalTop = startTop;
    dragging = true;
    panel.style.willChange = "transform";
    try {
      handle.setPointerCapture(pointerId);
    }
    catch (e) {
    }
    // A transparent, viewport-wide shield prevents fast pointer motion from
    // reaching the Zotero window behind the floating panel.
    shield = createInteractionShield(win, "grabbing", "drag");
    win.addEventListener("pointermove", onMove, true);
    win.addEventListener("pointerup", onUp, true);
    win.addEventListener("pointercancel", onUp, true);
    win.addEventListener("blur", onUp, true);
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  handle.addEventListener("pointerdown", start, true);
}

function makeResizable(panel, grip, direction, win) {
  let startX = 0;
  let startY = 0;
  let startW = 0;
  let startH = 0;
  let startLeft = 0;
  let pendingX = 0;
  let pendingY = 0;
  let frame = 0;
  let pointerId = null;
  let resizing = false;
  let shield = null;

  const applySize = () => {
    frame = 0;
    const dx = pendingX - startX;
    const dy = pendingY - startY;
    const maxWidth = Math.max(360, win.innerWidth - 20);
    const maxHeight = Math.max(300, win.innerHeight - 20);
    if (direction.indexOf("w") >= 0) {
      const rightEdge = startLeft + startW;
      let width = Math.max(360, Math.min(maxWidth, startW - dx));
      let left = rightEdge - width;
      if (left < 0) {
        left = 0;
        width = rightEdge;
      }
      panel.style.left = Math.round(left) + "px";
      panel.style.width = Math.round(width) + "px";
    }
    if (direction.indexOf("e") >= 0) {
      panel.style.width = Math.round(Math.max(360,
        Math.min(maxWidth, startW + dx))) + "px";
    }
    if (direction.indexOf("s") >= 0) {
      panel.style.height = Math.round(Math.max(300,
        Math.min(maxHeight, startH + dy))) + "px";
    }
  };
  const onMove = (e) => {
    if (!resizing || (pointerId !== null && e.pointerId !== pointerId)) {
      return;
    }
    pendingX = e.clientX;
    pendingY = e.clientY;
    if (!frame) {
      frame = win.requestAnimationFrame(applySize);
    }
    e.preventDefault();
  };
  const onUp = () => {
    if (!resizing) {
      return;
    }
    resizing = false;
    if (frame) {
      win.cancelAnimationFrame(frame);
      applySize();
    }
    win.removeEventListener("pointermove", onMove, true);
    win.removeEventListener("pointerup", onUp, true);
    win.removeEventListener("pointercancel", onUp, true);
    win.removeEventListener("blur", onUp, true);
    if (shield && shield.parentNode) {
      shield.remove();
    }
    shield = null;
    if (pointerId !== null && grip.hasPointerCapture
      && grip.hasPointerCapture(pointerId)) {
      try {
        grip.releasePointerCapture(pointerId);
      }
      catch (e) {
      }
    }
    pointerId = null;
    panel.style.willChange = "";
    if (direction.indexOf("w") >= 0) {
      prefSet("floatLeft", parseFloat(panel.style.left) || panel.offsetLeft);
    }
    prefSet("floatWidth", panel.offsetWidth);
    prefSet("floatHeight", panel.offsetHeight);
  };
  const start = (e) => {
    if (e.button !== 0) {
      return;
    }
    startX = e.clientX;
    startY = e.clientY;
    pendingX = startX;
    pendingY = startY;
    pointerId = e.pointerId;
    startW = panel.offsetWidth;
    startH = panel.offsetHeight;
    startLeft = parseFloat(panel.style.left) || panel.offsetLeft;
    resizing = true;
    panel.style.willChange = "width, height";
    try {
      grip.setPointerCapture(pointerId);
    }
    catch (e) {
    }
    const cursor = direction === "e" ? "ew-resize"
      : (direction === "s" ? "ns-resize" : "nwse-resize");
    shield = createInteractionShield(win, cursor, "resize");
    win.addEventListener("pointermove", onMove, true);
    win.addEventListener("pointerup", onUp, true);
    win.addEventListener("pointercancel", onUp, true);
    win.addEventListener("blur", onUp, true);
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  grip.addEventListener("pointerdown", start, true);
}

function togglePanelMaximize(panel, win) {
  if (panel.__aiRestoreBounds) {
    const b = panel.__aiRestoreBounds;
    panel.style.left = b.left + "px";
    panel.style.top = b.top + "px";
    panel.style.width = b.width + "px";
    panel.style.height = b.height + "px";
    panel.__aiRestoreBounds = null;
  }
  else {
    panel.__aiRestoreBounds = {
      left: parseFloat(panel.style.left) || panel.offsetLeft,
      top: parseFloat(panel.style.top) || panel.offsetTop,
      width: parseFloat(panel.style.width) || panel.offsetWidth,
      height: parseFloat(panel.style.height) || panel.offsetHeight,
    };
    panel.style.left = "24px";
    panel.style.top = "24px";
    panel.style.width = Math.max(420, win.innerWidth - 48) + "px";
    panel.style.height = Math.max(360, win.innerHeight - 72) + "px";
  }
  prefSet("floatLeft", parseFloat(panel.style.left) || panel.offsetLeft);
  prefSet("floatTop", parseFloat(panel.style.top) || panel.offsetTop);
  prefSet("floatWidth", parseFloat(panel.style.width) || panel.offsetWidth);
  prefSet("floatHeight", parseFloat(panel.style.height) || panel.offsetHeight);
}

function buildFloatPanel(win, sessionId) {
  const doc = win.document;
  const panel = xhtml(doc, "div");
  panel.id = PANEL_ID;
  panel.__sessionId = sessionId || activeSession().id;
  const width = parseInt(prefGet("floatWidth", 460), 10) || 460;
  const height = parseInt(prefGet("floatHeight", 600), 10) || 600;
  const savedLeft = prefGet("floatLeft", null);
  const savedTop = prefGet("floatTop", null);
  const viewportWidth = win.innerWidth || 1200;
  const viewportHeight = win.innerHeight || 800;
  // Clamp so a remembered position can never put the panel off-screen.
  const clamp = (value, max) => Math.max(0, Math.min(value, Math.max(0, max)));
  const left = savedLeft === null
    ? Math.max(40, viewportWidth - width - 60)
    : clamp(savedLeft, viewportWidth - 80);
  const top = savedTop === null ? 90 : clamp(savedTop, viewportHeight - 60);
  panel.setAttribute("style",
    "position:fixed;"
    + "left:" + left + "px;top:" + top + "px;"
    + "width:" + width + "px;height:" + height + "px;"
    + "display:flex;flex-direction:column;z-index:2147483647;overflow:hidden;"
    + "border:1px solid var(--fill-quarternary, rgba(127,127,127,.35));border-radius:16px;"
    + "background:var(--material-background, #fff);color:inherit;box-sizing:border-box;"
    + "box-shadow:0 22px 70px rgba(15,23,42,.28),0 4px 16px rgba(15,23,42,.16);"
    + "pointer-events:auto;isolation:isolate;-moz-window-dragging:no-drag;");
  setHTML(panel, FLOAT_TEMPLATE);
  panel.addEventListener("mousedown", (e) => e.stopPropagation());
  panel.addEventListener("pointerdown", (e) => e.stopPropagation());
  panel.addEventListener("dragstart", (e) => e.preventDefault());
  doc.documentElement.appendChild(panel);

  wireFloatHead(panel);
  mountFloatBody(panel);
  applyZoom(panel);
  // Restrict movement to the header and the explicit drag grip. This keeps
  // the transcript and the window edges from initiating a Zotero window drag.
  const head = fref(panel, "head");
  makeDraggable(panel, head, win);
  makeDraggable(panel, fref(panel, "sessionsbar"), win);
  makeResizable(panel, fref(panel, "resize-w"), "w", win);
  makeResizable(panel, fref(panel, "resize-e"), "e", win);
  makeResizable(panel, fref(panel, "resize-s"), "s", win);
  makeResizable(panel, fref(panel, "resize-sw"), "sw", win);
  makeResizable(panel, fref(panel, "grip"), "se", win);
  head.addEventListener("dblclick", (e) => {
    if (e.target.closest && e.target.closest("button")) {
      return;
    }
    togglePanelMaximize(panel, win);
  });
  // Ctrl + 滚轮也能缩放界面
  panel.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) {
      return;
    }
    e.preventDefault();
    stepZoom(panel, e.deltaY < 0 ? 0.1 : -0.1);
  }, { passive: false });
  // If the history file changed behind our back (restored backup, sync), take
  // the file version instead of overwriting it later.
  reloadHistoryIfChanged().then((changed) => {
    if (changed) {
      renderFloat(panel);
    }
  }).catch(() => {
  });
  return panel;
}

/**
 * Show the panel (open it, or bring it back into view if it already exists).
 * Closing is done with the ✕ button only, so that no entry point can make the
 * panel disappear when the user expected it to appear.
 */
function showFloatPanel() {
  try {
    const win = mainWindow();
    if (!win) {
      recordError("showFloatPanel", new Error("no main window"));
      return null;
    }
    const existing = win.document.getElementById(PANEL_ID);
    if (existing) {
      // A panel from an older build can be missing its controls; rebuild then.
      if (!fref(existing, "close") || !fref(existing, "send")) {
        log("rebuilding an incomplete panel");
        existing.remove();
        return showFloatPanel();
      }
      const rect = existing.getBoundingClientRect();
      const viewportWidth = win.innerWidth || 1200;
      const viewportHeight = win.innerHeight || 800;
      if (rect.right < 20 || rect.bottom < 20 || rect.left > viewportWidth - 20
        || rect.top > viewportHeight - 20) {
        existing.style.left = Math.max(20, viewportWidth - rect.width - 60) + "px";
        existing.style.top = "90px";
      }
      prefSet("panelOpen", true);
      return existing;
    }
    const panel = buildFloatPanel(win, activeSession().id);
    prefSet("panelOpen", true);
    const rect = panel.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      panel.remove();
      throw new Error("in-window panel came out with zero size");
    }
    diag.panel = "in-window ok";
    fref(panel, "q").focus();
    return panel;
  }
  catch (e) {
    recordError("showFloatPanel", e);
    return null;
  }
}

/** Kept for older call sites: same as showFloatPanel now. */
function toggleFloatPanel() {
  return showFloatPanel();
}

/* ------------------------------------------------------------------ *
 *  item-pane section
 * ------------------------------------------------------------------ */

const PANE_BODY_XHTML = `<html:div style="display:flex;flex-direction:column;gap:6px;font-size:12px;">
  <html:div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
    <html:select data-el="model" style="max-width:140px;">
      <html:option value="deepseek-chat">deepseek-chat</html:option>
      <html:option value="deepseek-reasoner">deepseek-reasoner</html:option>
    </html:select>
    <html:button data-el="float" title="打开悬浮窗">↗ 悬浮窗</html:button>
    <html:a data-el="settings" href="#" style="margin-left:auto;">设置</html:a>
  </html:div>
  <html:div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
    <html:span title="摘要和 PDF 全文都会自动读取">摘要 + PDF全文自动读取</html:span>
  </html:div>
  <html:div data-el="chips" style="display:flex;gap:4px;flex-wrap:wrap;"></html:div>
  <html:div data-el="composer" style="border:1px solid rgba(127,127,127,.35);border-radius:8px;
overflow:hidden;background:var(--material-background,Canvas);">
    <html:div data-el="imagePreview" style="display:none;align-items:center;gap:8px;padding:7px 7px 0;">
      <html:img data-el="imageThumb" alt="" style="width:64px;height:44px;object-fit:cover;
border-radius:6px;border:1px solid rgba(127,127,127,.3);">
      <html:div style="display:flex;flex-direction:column;gap:2px;min-width:0;flex:1;">
        <html:span data-el="imageName" style="font-size:11px;font-weight:600;overflow:hidden;
text-overflow:ellipsis;white-space:nowrap;"></html:span>
        <html:span data-el="imageMeta" style="font-size:10px;color:gray;"></html:span>
      </html:div>
      <html:button data-el="imgClear" title="移除这张图片">移除</html:button>
    </html:div>
    <html:textarea data-el="q" rows="3" placeholder="想问什么？Ctrl+Enter 发送；图片可直接粘贴到这里"
style="width:100%;box-sizing:border-box;resize:vertical;border:0;background:transparent;"></html:textarea>
  </html:div>
  <html:div style="display:flex;gap:4px;flex-wrap:wrap;">
    <html:button data-el="send">发送</html:button>
    <html:button data-el="stop">停止</html:button>
    <html:button data-el="save">存为笔记</html:button>
    <html:button data-el="clear">清空</html:button>
  </html:div>
  <html:div data-el="ctx" style="color:gray;font-size:11px;"></html:div>
  <html:div data-el="reason" style="display:none;white-space:pre-wrap;color:gray;font-size:11px;
max-height:120px;overflow:auto;border-left:2px solid rgba(127,127,127,.4);padding-left:6px;"></html:div>
  <html:div data-el="out" style="white-space:pre-wrap;max-height:320px;overflow:auto;
background:rgba(127,127,127,.10);padding:6px;border-radius:6px;"></html:div>
  <html:div data-el="status" style="color:gray;font-size:11px;"></html:div>
</html:div>`;
const PANE_HTML = [
  '<div style="display:flex;flex-direction:column;gap:6px;font-size:12px;">',
  '  <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">',
  '    <select data-el="model" style="max-width:140px;">',
  '      <option value="deepseek-chat">deepseek-chat</option>',
  '      <option value="deepseek-reasoner">deepseek-reasoner</option>',
  '    </select>',
  '    <button data-el="float" title="打开悬浮窗">↗ 悬浮窗</button>',
  '    <a data-el="settings" href="#" style="margin-left:auto;">设置</a>',
  '  </div>',
  '  <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">',
  '    <span title="摘要和 PDF 全文都会自动读取">摘要 + PDF全文自动读取</span>',
  '  </div>',
  '  <div data-el="chips" style="display:flex;gap:4px;flex-wrap:wrap;"></div>',
  '  <div data-el="composer" style="border:1px solid rgba(127,127,127,.35);'
  + 'border-radius:8px;overflow:hidden;background:var(--material-background,Canvas);">',
  '    <div data-el="imagePreview" style="display:none;align-items:center;gap:8px;padding:7px 7px 0;">',
  '      <img data-el="imageThumb" alt="" style="width:64px;height:44px;object-fit:cover;'
  + 'border-radius:6px;border:1px solid rgba(127,127,127,.3);">',
  '      <div style="display:flex;flex-direction:column;gap:2px;min-width:0;flex:1;">',
  '        <span data-el="imageName" style="font-size:11px;font-weight:600;'
  + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"></span>',
  '        <span data-el="imageMeta" style="font-size:10px;color:gray;"></span>',
  '      </div>',
  '      <button data-el="imgClear" title="移除这张图片">移除</button>',
  '    </div>',
  '    <textarea data-el="q" rows="3" '
  + 'placeholder="想问什么？Ctrl+Enter 发送；图片可直接粘贴到这里" '
  + 'style="width:100%;box-sizing:border-box;resize:vertical;border:0;'
  + 'background:transparent;"></textarea>',
  '  </div>',
  '  <div style="display:flex;gap:4px;flex-wrap:wrap;">',
  '    <button data-el="send">发送</button>',
  '    <button data-el="stop">停止</button>',
  '    <button data-el="save">存为笔记</button>',
  '    <button data-el="clear">清空</button>',
  '  </div>',
  '  <div data-el="ctx" style="color:gray;font-size:11px;"></div>',
  '  <div data-el="reason" style="display:none;white-space:pre-wrap;color:gray;font-size:11px;'
  + 'max-height:120px;overflow:auto;border-left:2px solid rgba(127,127,127,.4);padding-left:6px;"></div>',
  '  <div data-el="out" style="white-space:pre-wrap;max-height:320px;overflow:auto;'
  + 'background:rgba(127,127,127,.10);padding:6px;border-radius:6px;"></div>',
  '  <div data-el="status" style="color:gray;font-size:11px;"></div>',
  '</div>',
].join("\n");

const paneSessions = new Map();

function paneSessionFor(itemID) {
  if (!paneSessions.has(itemID)) {
    paneSessions.set(itemID, {
      messages: [], draft: "", answer: "", reasoning: "",
      status: "", busy: false, showSettings: false, abort: null, image: null,
    });
  }
  return paneSessions.get(itemID);
}

function q(body, name) {
  return body.querySelector('[data-el="' + name + '"]');
}

function renderPane(body, session) {
  if (session.showSettings) {
    return;
  }
  q(body, "model").value = prefGet("model", DEFAULT_MODEL);
  q(body, "out").innerHTML = markdownToHTML(session.answer);
  q(body, "out").scrollTop = q(body, "out").scrollHeight;
  q(body, "reason").style.display = session.reasoning ? "block" : "none";
  q(body, "reason").textContent = session.reasoning;
  q(body, "status").textContent = session.status;
  q(body, "send").disabled = session.busy;
  q(body, "stop").disabled = !session.busy;
  renderImagePreview(body, session);
}

function mountPaneSection(body, item) {
  const session = paneSessionFor(item.id);
  if (!body.querySelector('[data-el="q"]')) {
    setHTML(body, PANE_HTML);
  }
  const doc = body.ownerDocument;
  q(body, "model").addEventListener("change", (e) => {
    prefSet("model", e.target.value);
    session.status = "模型已切换为 " + e.target.value;
    renderPane(body, session);
  });
  // Open-or-focus: clicking this must never make the panel disappear.
  q(body, "float").addEventListener("click", () => showFloatPanel());
  q(body, "settings").addEventListener("click", (e) => {
    e.preventDefault();
    session.showSettings = true;
    mountSettings(body, session, () => mountPaneSection(body, item));
  });
  q(body, "send").addEventListener("click", () => askPane(body, item, session));
  q(body, "stop").addEventListener("click", () => {
    if (session.abort) {
      session.abort.abort();
    }
  });
  q(body, "save").addEventListener("click", async () => {
    await saveNoteFor(item, session, (status) => {
      session.status = status;
    });
    renderPane(body, session);
  });
  q(body, "clear").addEventListener("click", () => {
    session.messages = [];
    session.answer = "";
    session.reasoning = "";
    session.status = "已清空";
    renderPane(body, session);
  });
  if (q(body, "imgClear")) {
    q(body, "imgClear").addEventListener("click", () => {
      session.image = null;
      session.status = "已清除粘贴图片";
      renderPane(body, session);
    });
  }
  installPasteImageHandler(q(body, "q"), session, () => renderPane(body, session));
  q(body, "q").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      askPane(body, item, session);
    }
  });
  const chips = q(body, "chips");
  for (const [label, prompt] of PRESETS) {
    const button = xhtml(doc, "button");
    button.textContent = label;
    button.style.fontSize = "11px";
    button.addEventListener("click", () => {
      q(body, "q").value = prompt;
      askPane(body, item, session);
    });
    chips.appendChild(button);
  }
  renderPane(body, session);
}

function askPane(body, item, session) {
  const question = q(body, "q").value.trim();
  q(body, "q").value = "";
  runAsk({
    session,
    item,
    question,
    activeAttachment: activeReaderAttachment(),
    refs: {
      out: q(body, "out"),
      reason: q(body, "reason"),
      ctx: q(body, "ctx"),
    },
    render: () => renderPane(body, session),
  });
}

function onRender({ body, item }) {
  try {
    mountPaneSection(body, item);
    // Fluent labels inside the item pane can come out empty, so make sure the
    // section header always shows something.
    try {
      const section = body.closest("item-pane-custom-section");
      const collapsible = section && section.querySelector("collapsible-section");
      // Fluent writes the header text into textContent, so only fall back when
      // there really is no text at all. (Setting `label` unconditionally made
      // Zotero rebuild the section and drop its body.)
      const hasHeaderText = collapsible
        && String(collapsible.textContent || "").trim().length > 0;
      if (collapsible && !hasHeaderText && !collapsible.label) {
        collapsible.label = "大模型助手";
      }
    }
    catch (e) {
    }
  }
  catch (e) {
    Zotero.logError(e);
  }
}

function registerAI() {
  if (aiRegistered) {
    return;
  }
  if (!PANE_SECTION_ENABLED) {
    log("item-pane section disabled in this build");
    return;
  }
  if (!Zotero.ItemPaneManager || typeof Zotero.ItemPaneManager.registerSection !== "function") {
    log("ItemPaneManager unavailable - item pane section not registered");
    return;
  }
  Zotero.ItemPaneManager.registerSection({
    paneID: PANE_ID,
    pluginID: PLUGIN_ID,
    bodyXHTML: PANE_BODY_XHTML,
    header: {
      l10nID: "zotero-llm-assistant-pane-header",
      icon: "chrome://zotero-llm-assistant/content/icons/ai-16.svg",
    },
    sidenav: {
      l10nID: "zotero-llm-assistant-pane-sidenav",
      icon: "chrome://zotero-llm-assistant/content/icons/ai-20.svg",
      orderable: false,
    },
    sectionButtons: [
      {
        type: "llmAssistantOpen",
        icon: "chrome://zotero-llm-assistant/content/icons/ai-16.svg",
        l10nID: "zotero-llm-assistant-pane-open",
        onClick: () => showFloatPanel(),
      },
    ],
    onRender,
  });
  aiRegistered = true;
  log("item-pane section registered");
}


/* ------------------------------------------------------------------ *
 *  main-window wiring: Tools menu + shortcut
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 *  status, self-test, diagnostics and self-update
 * ------------------------------------------------------------------ */

function collectStatus() {
  const win = mainWindow();
  const doc = win && win.document;
  const key = prefGet("apiKey", "");
  const status = {
    plugin: PLUGIN_VERSION,
    zotero: Zotero.version,
    platform: Services.appinfo.OS,
    panelInMainWindow: !!(doc && doc.getElementById(PANEL_ID)),
    itemPaneSection: aiRegistered,
    itemPaneSectionEnabled: PANE_SECTION_ENABLED,
    itemPaneElement: !!(doc && doc.querySelector(
      'item-pane-custom-section[data-pane="' + PANE_ID + '"]')),
    toolsMenu: menusRegistered,
    shortcut: !!(doc && doc.getElementById("zotero-llm-assistant-key")),
    readerHooks: readerHooksRegistered,
    apiKey: key ? ("已保存（末 4 位 " + String(key).slice(-4) + "）") : "未填写",
    model: prefGet("model", DEFAULT_MODEL),
    apiUrl: prefGet("apiUrl", DEFAULT_API_URL),
    mathRenderer: katexRenderer
      ? ("KaTeX " + (katexRenderer.version || "已加载"))
      : (katexLoadAttempted ? "未加载" : "待加载"),
    lastError: diag.lastError || "无",
    errors: errorLog.slice(0, 5),
  };
  if (!SHARED_BUILD) {
    status.updateSource = prefGet("updateSource", DEFAULT_UPDATE_SOURCE);
  }
  return status;
}

/* >>> UPDATE-START >>> */
function isNewerVersion(remote, local) {
  try {
    return Zotero.Utilities.semverCompare(String(remote), String(local)) > 0;
  }
  catch (e) {
    return String(remote) !== String(local);
  }
}

async function readUpdateInfo() {
  const path = prefGet("updateSource", DEFAULT_UPDATE_SOURCE);
  const text = await IOUtils.readUTF8(path);
  const info = JSON.parse(text);
  if (!info || !info.version) {
    throw new Error("update.json 里没有 version 字段");
  }
  return info;
}

/**
 * Look at the local update folder. When a newer build is there, install it
 * (Zotero then reloads the plugin in place). `interactive` asks first.
 */
async function checkUpdate({ interactive, install }) {
  try {
    const info = await readUpdateInfo();
    const newer = isNewerVersion(info.version, PLUGIN_VERSION);
    if (!newer && !install) {
      return { ok: true, updated: false, message: "已是最新版 " + PLUGIN_VERSION };
    }
    if (interactive) {
      const win = mainWindow() || Services.wm.getMostRecentWindow(null);
      const text = "发现 Zotero LLM Assistant 新版本 " + info.version + "（当前 " + PLUGIN_VERSION + "）\n\n"
        + (info.notes ? info.notes + "\n\n" : "")
        + (newer ? "现在安装并重新载入插件吗？" : "本地版本不是更新，仍要强制安装吗？");
      if (!Services.prompt.confirm(win, "Zotero LLM Assistant", text)) {
        return { ok: true, updated: false, message: "已取消" };
      }
    }
    const sourcePath = prefGet("updateSource", DEFAULT_UPDATE_SOURCE);
    const base = PathUtils.parent(sourcePath);
    const xpiPath = info.xpi && info.xpi.indexOf(":") > 0
      ? info.xpi
      : PathUtils.join(base, info.xpi || "zotero-llm-assistant.xpi");
    const file = Zotero.File.pathToFile(xpiPath);
    if (!file.isFile()) {
      throw new Error("找不到更新包 " + xpiPath);
    }
    const AddonManager = ChromeUtils.importESModule(
      "resource://gre/modules/AddonManager.sys.mjs").AddonManager;
    const installer = await AddonManager.getInstallForFile(file);
    if (!installer || installer.error) {
      throw new Error("更新包无法安装（error "
        + ((installer && installer.error) || "unknown") + "）");
    }
    if (installer.addon && installer.addon.appDisabled) {
      throw new Error("更新包与当前 Zotero 版本不兼容");
    }
    await installer.install();
    return {
      ok: true, updated: true,
      message: "已安装 " + info.version + "，插件正在重新载入",
    };
  }
  catch (e) {
    const message = String((e && e.message) || e);
    if (/FILE_NOT_FOUND|not found|No such file/i.test(message)) {
      return {
        ok: true,
        updated: false,
        message: "没找到更新源文件：" + prefGet("updateSource", DEFAULT_UPDATE_SOURCE),
      };
    }
    recordError("checkUpdate", e);
    return { ok: false, updated: false, message: "更新检查失败：" + message };
  }
}
/* <<< UPDATE-END <<< */

async function apiPing() {
  const resp = await fetch(prefGet("apiUrl", DEFAULT_API_URL), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + prefGet("apiKey", ""),
    },
    body: JSON.stringify({
      model: prefGet("model", DEFAULT_MODEL),
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 8,
    }),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error("HTTP " + resp.status + " " + text.slice(0, 200));
  }
  return true;
}

async function selfTest() {
  const status = collectStatus();
  const checks = [
    ["面板已建立（主窗口内）", status.panelInMainWindow],
    ["条目面板栏目已注册", status.itemPaneSection],
    ["条目面板栏目已渲染", status.itemPaneElement],
    ["工具菜单已注册", status.toolsMenu],
    ["快捷键 Ctrl+Alt+A 已挂载", status.shortcut],
    ["阅读器划选钩子已挂载", status.readerHooks],
    ["API Key 已填写", status.apiKey.indexOf("已保存") === 0],
  ];
  let api = "未测试（缺少 API Key）";
  if (status.apiKey.indexOf("已保存") === 0) {
    try {
      await apiPing();
      api = "成功";
    }
    catch (e) {
      api = friendlyError(e.message);
    }
  }
  checks.push(["模型服务连通", api === "成功"]);
  return { checks, api, status };
}

function renderDiagnostics(container, session, back) {
  const status = collectStatus();
  const line = (label, value, ok) => {
    const mark = ok === undefined ? "·" : (ok ? "✓" : "✗");
    const color = ok === undefined ? "gray" : (ok ? "#2e7d32" : "#c62828");
    return '<div style="display:flex;gap:6px;font-size:1em;line-height:1.5;">'
      + '<span style="color:' + color + ';width:14px;">' + mark + '</span>'
      + '<span style="color:gray;min-width:140px;">' + label + '</span>'
      + '<span style="word-break:break-all;">' + escapeHTML(value) + '</span></div>';
  };
  const rows = [
    line("插件版本", status.plugin),
    line("Zotero", status.zotero + " / " + status.platform),
    line("悬浮面板（主窗口）", status.panelInMainWindow ? "已建立" : "未建立", status.panelInMainWindow),
    line("条目面板栏目", PANE_SECTION_ENABLED
      ? (status.itemPaneSection ? "已注册" : "未注册")
      : "已停用（改用工具栏按钮/菜单/快捷键）",
      PANE_SECTION_ENABLED ? status.itemPaneSection : undefined),
    line("工具菜单", status.toolsMenu ? "已注册" : "未注册", status.toolsMenu),
    line("快捷键", status.shortcut ? "已挂载" : "未挂载", status.shortcut),
    line("阅读器划选钩子", status.readerHooks ? "已挂载" : "未挂载", status.readerHooks),
    line("API Key", status.apiKey, status.apiKey.indexOf("已保存") === 0),
    line("模型", status.model),
    line("API 地址", status.apiUrl),
    line("公式渲染", status.mathRenderer, status.mathRenderer.indexOf("KaTeX") === 0),
    line("最近错误", status.lastError, status.lastError === "无" ? true : false),
  ];
  if (!SHARED_BUILD) {
    rows.splice(rows.length - 1, 0, line("更新源", status.updateSource));
  }
  const stats = historyStatsNow();
  rows.splice(rows.length - 1, 0,
    line("对话记录", stats.sessions + " 个对话 · " + stats.messages + " 条消息 · "
      + humanSize(stats.bytes)),
    line("记录文件", historyPath()));
  const bigWarning = stats.bytes > 5 * 1024 * 1024
    ? '<div style="font-size:.9em;color:#c62828;">记录文件已经超过 5 MB，建议导出备份后清理旧对话。</div>'
    : "";
  const errors = status.errors.length
    ? '<div style="font-size:.9em;color:gray;white-space:pre-wrap;max-height:100px;overflow:auto;'
      + 'background:rgba(127,127,127,.08);padding:6px;border-radius:6px;">'
      + escapeHTML(status.errors.join("\n")) + '</div>'
    : "";
  setHTML(container, [
    '<div style="display:flex;flex-direction:column;gap:8px;font-size:1em;">',
    '  <div style="font-weight:600;">诊断与自检</div>',
    rows.join("\n"),
    bigWarning,
    errors,
    '  <div style="display:flex;gap:4px;flex-wrap:wrap;">',
    '    <button data-el="run">运行自检</button>',
    SHARED_BUILD ? "" : '    <button data-el="update">检查更新</button>',
    '    <button data-el="cfg">设置</button>',
    '    <button data-el="back">返回</button>',
    '  </div>',
    '  <div style="display:flex;gap:4px;flex-wrap:wrap;align-items:center;'
    + 'border-top:1px solid rgba(127,127,127,.25);padding-top:6px;">',
    '    <span style="color:gray;">对话记录：</span>',
    '    <button data-el="export">导出备份</button>',
    '    <button data-el="reload">重新载入记录</button>',
    '    <button data-el="reveal">打开数据文件夹</button>',
    '    <input data-el="days" value="30" size="3" style="width:42px;" title="天">',
    '    <button data-el="prune">清理更早的对话</button>',
    '    <button data-el="wipe">清空全部历史</button>',
    '  </div>',
    '  <div data-el="result" style="color:gray;white-space:pre-wrap;font-size:.9em;'
    + 'text-align:center;"></div>',
    '</div>',
  ].join("\n"));
  const q = (name) => container.querySelector('[data-el="' + name + '"]');
  q("run").addEventListener("click", async () => {
    q("result").textContent = "自检中…";
    const report = await selfTest();
    q("result").textContent = report.checks
      .map(([label, ok]) => (ok ? "✓ " : "✗ ") + label).join("\n")
      + "\n模型服务：" + report.api;
  });
  if (q("update")) {
    q("update").addEventListener("click", async () => {
      q("result").textContent = "检查更新…";
      const result = await checkUpdate({ interactive: true });
      q("result").textContent = result.message;
    });
  }
  q("cfg").addEventListener("click", () => {
    session.showSettings = true;
    mountSettings(container, session, () => {
      session.showSettings = false;
      renderDiagnostics(container, session, back);
    });
  });
  q("back").addEventListener("click", () => {
    session.showDiagnostics = false;
    back();
  });
  q("export").addEventListener("click", async () => {
    q("result").textContent = "导出中…";
    try {
      const path = await exportHistory();
      q("result").textContent = "已导出到：\n" + path;
    }
    catch (e) {
      q("result").textContent = "导出失败：" + e.message;
    }
  });
  q("reveal").addEventListener("click", async () => {
    try {
      await Zotero.File.reveal(historyPath());
    }
    catch (e) {
      q("result").textContent = "打开文件夹失败：" + e.message;
    }
  });
  q("reload").addEventListener("click", async () => {
    q("result").textContent = "正在从磁盘重新读取…";
    await loadHistory();
    renderDiagnostics(container, session, back);
    const result = container.querySelector('[data-el="result"]');
    if (result) {
      result.textContent = "已从磁盘重新载入 " + sessions.length + " 个对话";
    }
  });
  q("prune").addEventListener("click", () => {
    const parsed = parseInt(q("days").value, 10);
    const days = isNaN(parsed) ? 30 : parsed;
    const removed = pruneHistory(days);
    renderDiagnostics(container, session, back);
    const result = container.querySelector('[data-el="result"]');
    if (result) {
      result.textContent = removed
        ? ("已删除 " + removed + " 个超过 " + days + " 天未用的对话")
        : "没有符合条件的旧对话";
    }
  });
  q("wipe").addEventListener("click", () => {
    const win = mainWindow();
    if (!Services.prompt.confirm(win, "清空全部历史",
      "将删除所有对话记录（只保留一个空的当前对话）。\n建议先点“导出备份”。确定继续吗？")) {
      return;
    }
    clearAllHistory();
    renderDiagnostics(container, session, back);
    const result = container.querySelector('[data-el="result"]');
    if (result) {
      result.textContent = "已清空全部历史（保留一个空对话）";
    }
  });
}

function escapeHTML(text) {
  return String(text === undefined || text === null ? "" : text)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Return the open in-window panel, creating it if needed. */
function ensurePanel() {
  try {
    const win = mainWindow();
    const session = activeSession();
    if (win) {
      const panel = win.document.getElementById(PANEL_ID);
      if (panel) {
        return panel;
      }
    }
    if (win) {
      const panel = buildFloatPanel(win, session.id);
      prefSet("panelOpen", true);
      return panel;
    }
  }
  catch (e) {
    recordError("ensurePanel", e);
  }
  return null;
}

async function ensurePanelAsync() {
  let panel = ensurePanel();
  for (let i = 0; i < 12 && !panel; i++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    panel = ensurePanel();
  }
  return panel;
}

/**
 * Called from the PDF reader's text-selection popup.
 * mode "explain": ask for a plain-language explanation right away.
 * mode "ask": drop the quote into the panel input so the user can ask anything.
 */
async function askAboutSelection(reader, text, mode) {
  const attachment = reader && reader.itemID ? Zotero.Items.get(reader.itemID) : null;
  const item = (attachment && (attachment.parentItem || attachment)) || targetItem(mainWindow());
  // One conversation per paper: reuse the conversation bound to this item, or
  // start a new one named after it.
  const session = item ? sessionForItem(item) : activeSession();
  activeSessionId = session.id;
  const panel = await ensurePanelAsync();
  if (!panel) {
    recordError("askAboutSelection", new Error("panel is not available"));
    return;
  }
  panel.__sessionId = session.id;
  renderFloat(panel);
  if (mode === "ask") {
    const input = fref(panel, "q");
    input.value = "关于这段文字：\n“" + text + "”\n\n";
    input.focus();
    try {
      input.setSelectionRange(input.value.length, input.value.length);
    }
    catch (e) {
    }
    session.status = "已把选中的句子放进输入框，接着写你的问题";
    renderFloat(panel);
    return;
  }
  const trimmed = String(text || "").trim();
  const singleWord = /^[A-Za-z][A-Za-z'’\-]*$/.test(trimmed);
  let question;
  if (mode === "phonetic") {
    question = "请把下面这段文字里较难的单词（尤其是专业术语）逐个列出，每个给出："
      + "英式音标、美式音标、词性、中文意思；最后挑出 3 个关键词说明它在这段里的具体含义："
      + "\n\n“" + trimmed + "”";
  }
  else if (singleWord) {
    // 单个单词：先给音标，再解释
    question = "请先用一行给出这个词的音标（英式 / 美式，用 IPA），"
      + "再说明它的词性、中文意思，以及它在这篇文献语境下的含义：\n\n“" + trimmed + "”";
  }
  else {
    question = "请用中文解释下面这段话的意思，并说明它在这篇文献里的作用；"
      + "如果涉及专业术语、数据或地名，请一并说明：\n\n“" + trimmed + "”";
  }
  session.liveQuestion = question;
  session.answer = "";
  session.reasoning = "";
  renderTranscript(panel);
  runAsk({
    session,
    items: item ? [item] : [],
    question,
    extra: text,
    activeAttachment: attachment,
    refs: { ctx: fref(panel, "ctx") },
    onToken: () => streamInto(panel),
    onThink: () => {
      const reason = fref(panel, "reason");
      if (reason) {
        reason.style.display = "block";
        reason.textContent = session.reasoning;
      }
    },
    onDone: () => {
      session.liveQuestion = "";
      session.updatedAt = Date.now();
      saveHistory();
      renderFloat(panel);
    },
    render: () => renderFloat(panel),
  });
}

function registerReaderHooks() {
  if (readerHooksRegistered) {
    return;
  }
  try {
    if (!Zotero.Reader || typeof Zotero.Reader.registerEventListener !== "function") {
      recordError("registerReaderHooks", new Error("Zotero.Reader unavailable"));
      return;
    }
    Zotero.Reader.registerEventListener("renderTextSelectionPopup", (event) => {
      try {
        const { reader, doc, params, append } = event;
        const text = ((params && params.annotation && params.annotation.text) || "").trim();
        if (!text) {
          return;
        }
        // The listener can survive a plugin upgrade, so always clear our own
        // previous injection first and never leave two copies behind.
        for (const stale of Array.from(doc.querySelectorAll("[data-zotero-llm-assistant]"))) {
          const section = stale.closest(".section");
          (section || stale).remove();
        }
        const wrap = doc.createElement("div");
        wrap.setAttribute("data-zotero-llm-assistant", "1");
        wrap.setAttribute("style", "display:flex;gap:6px;margin-top:6px;");
        const styleOf = "flex:1 1 0;white-space:nowrap;font-size:12px;line-height:1.6;"
          + "padding:2px 6px;cursor:pointer;";
        const explain = doc.createElement("button");
        explain.setAttribute("style", styleOf);
        explain.textContent = "大模型解释";
        explain.title = "用大模型解释这句话";
        const ask = doc.createElement("button");
        ask.setAttribute("style", styleOf);
        ask.textContent = "大模型提问";
        ask.title = "就这句话向大模型提问";
        const phonetic = doc.createElement("button");
        phonetic.setAttribute("style", styleOf);
        phonetic.textContent = "音标";
        phonetic.title = "列出这段话里的生词，并给英式/美式音标和中文意思";
        const run = (mode) => (e) => {
          try {
            e.preventDefault();
            e.stopPropagation();
          }
          catch (err) {
          }
          askAboutSelection(reader, text, mode);
        };
        explain.addEventListener("click", run("explain"));
        ask.addEventListener("click", run("ask"));
        phonetic.addEventListener("click", run("phonetic"));
        wrap.appendChild(explain);
        wrap.appendChild(ask);
        wrap.appendChild(phonetic);
        append(wrap);
      }
      catch (e) {
        recordError("renderTextSelectionPopup", e);
      }
    }, PLUGIN_ID);
    readerHooksRegistered = true;
    log("reader text-selection hooks registered");
  }
  catch (e) {
    recordError("registerReaderHooks", e);
  }
}

/**
 * Tools menu entries. MenuManager's l10nID labels proved unreliable inside the
 * menupopup (they came out blank), so the items are created with explicit
 * labels instead.
 */
function injectToolsMenu(win) {
  try {
    const doc = win.document;
    const popup = doc.getElementById("menu_ToolsPopup");
    if (!popup) {
      recordError("injectToolsMenu", new Error("no Tools popup"));
      return;
    }
    // Drop the empty items registered by the previous version, if any.
    try {
      Zotero.MenuManager.unregisterMenu("zotero-llm-assistant-menu");
    }
    catch (e) {
    }
    const staleWindowItem = doc.getElementById("zotero-llm-assistant-menuitem-window");
    if (staleWindowItem) {
      staleWindowItem.remove();
    }
    if (!doc.getElementById("zotero-llm-assistant-menuseparator")) {
      const separator = doc.createXULElement("menuseparator");
      separator.id = "zotero-llm-assistant-menuseparator";
      popup.appendChild(separator);
    }
    const entries = [
      ["zotero-llm-assistant-menuitem", "大模型助手（悬浮窗）", () => toggleFloatPanel()],
    ];
    if (!SHARED_BUILD) {
      entries.push(["zotero-llm-assistant-menuitem-update", "检查大模型助手更新",
        () => checkUpdate({ interactive: true })]);
    }
    for (const [id, label, handler] of entries) {
      // Create or update in place, so label changes apply without a restart.
      let item = doc.getElementById(id);
      if (!item) {
        item = doc.createXULElement("menuitem");
        item.id = id;
        item.addEventListener("command", handler);
        popup.appendChild(item);
      }
      item.setAttribute("label", label);
    }
    menusRegistered = true;
    log("Tools menu injected");
  }
  catch (e) {
    recordError("injectToolsMenu", e);
  }
}

/** Toolbar button in the main window - the most visible way in. */
function injectToolbarButton(win) {
  try {
    const doc = win.document;
    let button = doc.getElementById("zotero-llm-assistant-toolbar-button");
    if (button) {
      // Update in place: an earlier version left a 6px-wide button behind.
      button.setAttribute("tooltiptext", "Zotero 大模型助手 Ctrl+Shift+A");
      applyToolbarButtonStyle(button);
      return;
    }
    const toolbar = doc.getElementById("zotero-toolbar-item-tree")
      || doc.getElementById("zotero-toolbar-collection-tree");
    if (!toolbar) {
      recordError("injectToolbarButton", new Error("no Zotero toolbar found"));
      return;
    }
    button = doc.createXULElement("toolbarbutton");
    button.id = "zotero-llm-assistant-toolbar-button";
    button.className = "zotero-tb-button";
    button.setAttribute("tooltiptext", "Zotero 大模型助手 Ctrl+Shift+A");
    applyToolbarButtonStyle(button);
    button.addEventListener("command", () => toggleFloatPanel());
    toolbar.appendChild(button);
    log("toolbar button added");
  }
  catch (e) {
    recordError("injectToolbarButton", e);
  }
}

function applyToolbarButtonStyle(button) {
  const icon = "url(chrome://zotero-llm-assistant/content/icons/ai-16.svg)";
  button.setAttribute("style",
    "min-width:30px;width:30px;min-height:30px;height:30px;max-height:30px;padding:0;"
    + "flex:0 0 auto;display:flex;align-items:center;justify-content:center;"
    + "background-color:currentColor;background-image:none;"
    + "mask-image:" + icon + ";mask-repeat:no-repeat;mask-position:center;mask-size:16px;"
    + "-webkit-mask-image:" + icon + ";");
}

/** Keyboard shortcuts for the main window. */
function injectShortcut(win) {
  try {
    const doc = win.document;
    const keyset = doc.getElementById("mainKeyset");
    if (!keyset) {
      recordError("injectShortcut", new Error("no mainKeyset found"));
      return;
    }
    // XUL matches the produced character, so letters must be lowercase.
    const bindings = [
      ["zotero-llm-assistant-key", "accel,shift", "a"],
      ["zotero-llm-assistant-key-alt", "accel,alt", "a"],
    ];
    for (const [id, modifiers, letter] of bindings) {
      // Update in place if it exists, so an earlier (broken) binding is fixed.
      let key = doc.getElementById(id);
      if (!key) {
        key = doc.createXULElement("key");
        key.id = id;
        key.addEventListener("command", () => toggleFloatPanel());
        keyset.appendChild(key);
      }
      key.setAttribute("modifiers", modifiers);
      key.setAttribute("key", letter);
    }
  }
  catch (e) {
    recordError("injectShortcut", e);
  }
}

/** Everything that has to happen for each main window. */
function injectWindowExtras(win) {
  if (!win || !win.document) {
    return;
  }
  try {
    // Without this the plugin's own Fluent strings never reach the window, which
    // is why menu items came out with empty labels.
    if (win.MozXULElement && win.MozXULElement.insertFTLIfNeeded) {
      win.MozXULElement.insertFTLIfNeeded("zotero-llm-assistant.ftl");
    }
  }
  catch (e) {
    recordError("insertFTLIfNeeded", e);
  }
  try {
    const stale = win.document.getElementById("zotero-llm-assistant-menuitem");
    // keep any existing menu item; injectToolsMenu refreshes its label
  }
  catch (e) {
  }
  try {
    const panel = win.document.getElementById(PANEL_ID);
    const brand = panel && panel.querySelector('[data-el="head"] > span');
    if (brand) {
      brand.textContent = "LLM";
    }
  }
  catch (e) {
  }
  injectToolbarButton(win);
  injectShortcut(win);
  injectToolsMenu(win);
}

function onMainWindowLoad({ window }) {
  injectWindowExtras(window);
}

function onMainWindowUnload() {
  // the panel lives inside the window, so nothing to clean up here
}


/* ------------------------------------------------------------------ *
 *  bootstrap lifecycle
 * ------------------------------------------------------------------ */

function registerChrome(rootURI) {
  const aomStartup = Components.classes["@mozilla.org/addons/addon-manager-startup;1"]
    .getService(Components.interfaces.amIAddonManagerStartup);
  const manifestURI = Services.io.newURI(rootURI + "manifest.json");
  chromeHandle = aomStartup.registerChrome(manifestURI, [
    ["content", "zotero-llm-assistant", rootURI + "chrome/content/"],
  ]);
}

function startup({ id, version, rootURI }, reason) {
  // Zotero calls install()/startup() on plugin upgrade but not shutdown(), so a
  // panel left over from the previous build would stay in the window with dead
  // buttons (✕ / — did nothing). Remove it and let the panel be rebuilt fresh.
  try {
    const staleWindow = mainWindow();
    const stalePanel = staleWindow && staleWindow.document.getElementById(PANEL_ID);
    if (stalePanel) {
      stalePanel.remove();
      log("removed stale panel from a previous build");
    }
  }
  catch (e) {
    recordError("startup.removeStalePanel", e);
  }
  if (!SHARED_BUILD) {
    // The bridge must come first and must not depend on anything below.
    Zotero.Server.Endpoints[ENDPOINT] = LLMAssistantBridge;
    log("v" + PLUGIN_VERSION + " bridge on " + ENDPOINT + " (zotero " + Zotero.version + ")");
  }
  else {
    log("v" + PLUGIN_VERSION + " shared build (no bridge, no update channel)");
  }

  pluginRootURI = rootURI || "";
  try {
    loadKatexRenderer();
  }
  catch (e) {
    recordError("startup.loadKatexRenderer", e);
  }

  try {
    registerChrome(rootURI);
  }
  catch (e) {
    Zotero.logError(e);
  }

  try {
    const win = mainWindow();
    if (win && win.document.readyState === "complete") {
      injectWindowExtras(win);
    }
  }
  catch (e) {
    recordError("startup.injectShortcut", e);
  }

  Zotero.initializationPromise.then(async () => {
    // Load the saved conversations first: nothing may create or save a session
    // before the on-disk state is in memory.
    await loadHistory();
    try {
      registerReadingContextTracking();
    }
    catch (e) {
      recordError("startup.registerReadingContextTracking", e);
    }
    try {
      registerAI();
    }
    catch (e) {
      recordError("startup.registerAI", e);
    }
    try {
      registerReaderHooks();
    }
    catch (e) {
      recordError("startup.registerReaderHooks", e);
    }
    try {
      const win = mainWindow();
      if (win) {
        injectToolsMenu(win);
      }
    }
    catch (e) {
      recordError("startup.injectToolsMenu", e);
    }
    // Show the panel on startup unless the user closed it last time, so a fresh
    // install is immediately visible. The panel always lives in Zotero's main
    // window; there is no separate-window fallback.
    if (prefGet("panelOpen", "first-run") === false) {
      return;
    }
    setTimeout(() => {
      try {
        const win = mainWindow();
        if (!win) {
          throw new Error("no main window");
        }
        if (win.document.getElementById(PANEL_ID)) {
          return;
        }
        const panel = buildFloatPanel(win, activeSession().id);
        const rect = panel.getBoundingClientRect();
        if (!rect.width || !rect.height) {
          panel.remove();
          throw new Error("in-window panel came out with zero size");
        }
        prefSet("panelOpen", true);
        renderFloat(panel);
        diag.panel = "auto-opened in-window";
      }
      catch (e) {
        recordError("autoOpen", e);
      }
    }, 800);
    if (!SHARED_BUILD) {
      // Quietly look for a newer build in the local update folder.
      setTimeout(() => {
        checkUpdate({ interactive: true }).catch(() => {
        });
      }, 6000);
    }
  });
}

function shutdown() {
  unregisterReadingContextTracking();
  if (!SHARED_BUILD) {
    try {
      delete Zotero.Server.Endpoints[ENDPOINT];
    }
    catch (e) {
    }
  }
  try {
    if (aiRegistered) {
      Zotero.ItemPaneManager.unregisterSection(PANE_ID);
      aiRegistered = false;
    }
  }
  catch (e) {
  }
  try {
    const win = mainWindow();
    if (win && win.document) {
      const doc = win.document;
      const panel = doc.getElementById(PANEL_ID);
      if (panel) {
        panel.remove();
      }
      // Remove the window UI this plugin added, so an uninstall is clean even
      // before Zotero is restarted.
      for (const id of ["zotero-llm-assistant-toolbar-button", "zotero-llm-assistant-key", "zotero-llm-assistant-key-alt",
        "zotero-llm-assistant-menuitem", "zotero-llm-assistant-menuitem-window", "zotero-llm-assistant-menuitem-update",
        "zotero-llm-assistant-menuseparator"]) {
        const node = doc.getElementById(id);
        if (node) {
          node.remove();
        }
      }
    }
  }
  catch (e) {
  }
  try {
    if (menusRegistered) {
      Zotero.MenuManager.unregisterMenu("zotero-llm-assistant-menu");
      menusRegistered = false;
    }
  }
  catch (e) {
  }
  try {
    if (chromeHandle) {
      chromeHandle.destruct();
      chromeHandle = null;
    }
  }
  catch (e) {
  }
  log("stopped");
}

function install() {}

function uninstall() {}
