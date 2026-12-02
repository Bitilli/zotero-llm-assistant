const fs = require("fs");
const vm = require("vm");

const sourcePath = process.argv[2] || "src/bootstrap.js";
const source = fs.readFileSync(sourcePath, "utf8");

for (const forbidden of [
  "var floatWindows",
  "function openSessionWindow(",
  "function closeAllFloatWindows(",
  "floatWindowOpen",
]) {
  if (source.includes(forbidden)) {
    throw new Error("Detached-window code remains: " + forbidden);
  }
}

for (const required of [
  'data-el="imagePreview"',
  'data-el="imageThumb"',
  'data-el="imageName"',
  'data-el="imageMeta"',
  'data-el="imgClear"',
  "function renderImagePreview(",
  'Services.prompt.confirm(win, "清空当前对话"',
  "() => panelSession(panel)",
  "session.runEpoch = (session.runEpoch || 0) + 1",
  "实时跟随活动 PDF 或选中条目",
  "function registerReadingContextTracking(",
  "tabs.getTabInfo(tabs.selectedID)",
  "Services.focus && Services.focus.activeWindow",
  "!session.autoItemKey || session.autoItemKey !== current[0].key",
  "function activeReaderAttachment(",
  "当前打开的 PDF 附件",
  "当前 PDF：",
]) {
  if (!source.includes(required)) {
    throw new Error("Missing composer image-preview contract: " + required);
  }
}

if (source.includes("function wireFloatBody(panel) {\n  const session = panelSession(panel);")) {
  throw new Error("Conversation controls still capture the initially selected session");
}

const start = source.indexOf("function bytesToBase64(");
const end = source.indexOf("const FIGURE_REF_RE");
if (start < 0 || end < 0) {
  throw new Error("Could not locate image helper code");
}

const nodes = {
  imagePreview: { style: {} },
  imageThumb: {
    attrs: {},
    set src(value) { this.attrs.src = value; },
    get src() { return this.attrs.src; },
    set alt(value) { this.attrs.alt = value; },
    removeAttribute(name) { delete this.attrs[name]; },
  },
  imageName: { textContent: "" },
  imageMeta: { textContent: "" },
};
const root = {
  querySelector(selector) {
    const name = /data-el="([^"]+)"/.exec(selector);
    return name ? nodes[name[1]] || null : null;
  },
};

const context = {
  console,
  root,
  session: {
    image: {
      name: "figure.png",
      mime: "image/png",
      bytes: new Uint8Array([1, 2, 3]),
      dataUrl: "data:image/png;base64,AQID",
    },
  },
};
vm.createContext(context);
vm.runInContext(
  source.slice(start, end) + "\nthis.renderImagePreview = renderImagePreview;",
  context
);
context.renderImagePreview(context.root, context.session);

if (nodes.imagePreview.style.display !== "flex") {
  throw new Error("Image preview was not shown");
}
if (nodes.imageThumb.src !== "data:image/png;base64,AQID") {
  throw new Error("Image thumbnail does not use the cached data URL");
}
if (nodes.imageName.textContent !== "figure.png") {
  throw new Error("Image file name was not rendered");
}
if (!nodes.imageMeta.textContent.includes("IMAGE/PNG")) {
  throw new Error("Image metadata was not rendered");
}

context.renderImagePreview(context.root, { image: null });
if (nodes.imagePreview.style.display !== "none") {
  throw new Error("Image preview was not hidden after removal");
}

console.log("UI contract and image preview test passed.");
