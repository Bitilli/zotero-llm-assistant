const fs = require("fs");
const vm = require("vm");

const sourcePath = process.argv[2] || "src/bootstrap.js";
const source = fs.readFileSync(sourcePath, "utf8");

function sliceBetween(startText, endText) {
  const start = source.indexOf(startText);
  const end = source.indexOf(endText, start);
  if (start < 0 || end < 0) {
    throw new Error("Could not find code slice: " + startText);
  }
  return source.slice(start, end);
}

const code = [
  sliceBetween("function markdownInline(", "function markdownToHTML("),
  sliceBetween("function markdownToHTML(", "function transcriptHTML("),
  sliceBetween("function escapeHTML(", "/** Return the open panel"),
  sliceBetween("function sanitizeLegacyFulltextGuidance(", "function friendlyError("),
].join("\n");

const context = { console };
vm.createContext(context);
vm.runInContext(code + "\nthis.markdownToHTML = markdownToHTML;", context);
vm.runInContext(code + "\nthis.sanitizeLegacyFulltextGuidance = sanitizeLegacyFulltextGuidance;", context);

const sample = [
  "### 研究结论",
  "",
  "这是 **加粗文字**，这里还有 `inline code`。",
  "",
  "- 第一点",
  "- 第二点",
  "",
  "> 一段引用",
  "",
  "```",
  "const x = 1;",
  "```",
].join("\n");
const html = context.markdownToHTML(sample);

for (const fragment of [
  "<h3>研究结论</h3>",
  "<strong>加粗文字</strong>",
  "<code>inline code</code>",
  "<ul>",
  "<blockquote>",
  "<pre><code>",
]) {
  if (!html.includes(fragment)) {
    throw new Error("Missing rendered fragment: " + fragment + "\n" + html);
  }
}
if (html.includes("**加粗文字**") || html.includes("### 研究结论")) {
  throw new Error("Raw Markdown markers remain:\n" + html);
}

const legacy = "正文结果如上。若需细节，请勾选面板上的「PDF全文」后重新提问。";
const cleaned = context.sanitizeLegacyFulltextGuidance(legacy);
if (cleaned.includes("勾选") || cleaned.includes("PDF全文")) {
  throw new Error("Legacy fulltext instruction was not removed: " + cleaned);
}

console.log("Markdown rendering test passed.");
