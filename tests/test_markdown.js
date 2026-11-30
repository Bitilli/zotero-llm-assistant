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
  sliceBetween("var pluginRootURI", "function markdownInline("),
  sliceBetween("function markdownInline(", "function markdownToHTML("),
  sliceBetween("function markdownToHTML(", "function transcriptHTML("),
  sliceBetween("function escapeHTML(", "function ensurePanel("),
  sliceBetween("function sanitizeLegacyFulltextGuidance(", "function friendlyError("),
].join("\n");

const context = { console };
vm.createContext(context);
vm.runInContext(code + "\nthis.markdownToHTML = markdownToHTML;"
  + "\nthis.sanitizeLegacyFulltextGuidance = sanitizeLegacyFulltextGuidance;"
  + "\nthis.setKatexRenderer = function (value) { katexRenderer = value; };", context);
context.setKatexRenderer(require("../src/chrome/content/vendor/katex/katex.min.js"));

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

const formulaHTML = context.markdownToHTML([
  "速度可写为 $v_t = \\frac{\\Delta h}{\\Delta t}$。",
  "",
  "$$",
  "\\sigma = \\sqrt{\\frac{\\sum (x_i-\\bar{x})^2}{n}}",
  "$$",
  "",
  "也可写作 \\(E = mc^2\\)。",
  "",
  "```latex",
  "\\int_0^1 x^2\\,dx",
  "```",
  "",
  "\\begin{aligned}",
  "a &= b + c \\\\",
  "d &= e",
  "\\end{aligned}",
].join("\n"));
for (const fragment of [
  'class="ai-math-inline"',
  'class="ai-math-display"',
  "<math",
  "msup",
  "mfrac",
  "mtable",
  "msubsup",
]) {
  if (!formulaHTML.includes(fragment)) {
    throw new Error("Formula rendering is missing: " + fragment + "\n" + formulaHTML);
  }
}
if (formulaHTML.includes("MATH0") || formulaHTML.includes("MATH1")) {
  throw new Error("Internal math placeholder leaked into HTML:\n" + formulaHTML);
}
const visibleFormulaHTML = formulaHTML.replace(
  /<annotation\b[^>]*>[\s\S]*?<\/annotation>/g,
  ""
);
if (visibleFormulaHTML.includes("\\frac")) {
  throw new Error("Raw TeX command leaked into rendered output:\n" + formulaHTML);
}

const mathEdgeCases = context.markdownToHTML(
  "价格 $100 与 $200；行内代码 `$x$` 不应渲染；普通星号 a*b 保留。"
);
if (mathEdgeCases.includes('class="ai-math-')) {
  throw new Error("Currency or inline-code text was treated as a formula:\n"
    + mathEdgeCases);
}
if (!mathEdgeCases.includes("a*b")) {
  throw new Error("Plain asterisks were unexpectedly altered:\n" + mathEdgeCases);
}

const legacy = "正文结果如上。若需细节，请勾选面板上的「PDF全文」后重新提问。";
const cleaned = context.sanitizeLegacyFulltextGuidance(legacy);
if (cleaned.includes("勾选") || cleaned.includes("PDF全文")) {
  throw new Error("Legacy fulltext instruction was not removed: " + cleaned);
}

console.log("Markdown rendering test passed.");
