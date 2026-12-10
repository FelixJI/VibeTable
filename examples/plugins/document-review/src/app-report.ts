import type { DocumentDiffLocation, DocumentDiffRichRun } from "@vibetable/plugin-sdk";
import type { ReviewReport } from "./review.js";

type Source = ReviewReport["sources"][number];
type Side = Source["before"];

const kinds: Record<Source["kind"], string> = {
  insert: "新增", delete: "删除", replace: "替换", move: "移动", format: "格式变更",
  table: "表格变更", comment: "批注变更", other: "其他变更",
};
const confidences: Record<Source["confidence"], string> = { exact: "精确比对", normalized: "归一化比对", heuristic: "启发式匹配" };
const parts: Record<DocumentDiffLocation["part"], string> = {
  body: "正文", header: "页眉", footer: "页脚", footnote: "脚注", endnote: "尾注", textBox: "文本框", worksheet: "工作表",
};
const areas: Record<ReviewReport["coverage"]["areas"][number]["area"], string> = {
  visibleText: "可见文字", structure: "结构", formatting: "格式", tables: "表格",
  headersFooters: "页眉与页脚", notes: "注释", textBoxes: "文本框", comments: "批注",
  images: "图像", fields: "域", pagination: "分页", worksheetValues: "单元格值",
  worksheetFormulas: "公式", worksheetStyles: "工作表样式", worksheetMerges: "合并单元格",
  worksheetVisibility: "工作表可见性",
};
const coverageStatus = { covered: "已覆盖", partial: "部分覆盖", notCovered: "未覆盖" };
const warnings: Record<ReviewReport["warnings"][number], string> = {
  resultTruncated: "宿主比较结果已截断。",
  partialCoverage: "宿主仅覆盖部分内容类型。",
  existingRevisionsNormalized: "宿主已对文档中既有的修订标记进行归一化。",
  cachedValuesNotRecalculated: "公式使用已缓存的值，宿主未重新计算。",
};

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function displayLocation(value: DocumentDiffLocation): string {
  const labels = [parts[value.part]];
  if (value.sheetName !== null) labels.push(value.sheetName);
  if (value.cellAddress !== null) labels.push(value.cellAddress);
  if (value.sectionIndex !== null) labels.push("第 " + (value.sectionIndex + 1) + " 节");
  if (value.paragraphIndex !== null) labels.push("位置 " + (value.paragraphIndex + 1));
  if (value.tableIndex !== null) labels.push("表 " + (value.tableIndex + 1));
  if (value.rowIndex !== null) labels.push("行 " + (value.rowIndex + 1));
  if (value.columnIndex !== null) labels.push("列 " + (value.columnIndex + 1));
  if (value.nearestHeading !== null) labels.push(value.nearestHeading);
  return labels.join(" · ");
}

const runRoles: Record<DocumentDiffRichRun["role"], string> = {
  context: "上下文", inserted: "新增", deleted: "删除", changed: "修改",
};

export function describeRun(run: DocumentDiffRichRun): [string, string][] {
  const flag = (value: boolean | null): string => value === null ? "未知" : value ? "有" : "无";
  return [
    ["粗体", flag(run.bold)], ["斜体", flag(run.italic)],
    ["下划线", flag(run.underline)], ["删除线", flag(run.strike)],
    ["字号", run.fontSizePt === null ? "未知" : run.fontSizePt + " pt"],
    ["字体", run.fontFamily ?? "未知"], ["前景色", run.foreground ?? "未知"],
    ["背景色", run.background ?? "未知"], ["样式", run.styleName ?? "未知"],
  ];
}

function displayFormat(side: Side, show: boolean): HTMLElement {
  const runs = side.richRuns;
  if (runs === null) return element("p", "宿主未提供此侧的富文本片段。", "meta");

  const format = element("details", undefined, "source-format");
  format.dataset.testid = "review-source-format";
  format.open = show;
  const label = "富文本格式 · " + runs.length + " 个片段" + (side.richRunsTruncated ? "（已截断）" : "");
  format.append(element("summary", label));
  for (const run of runs) {
    const item = element("div", undefined, "format-run");
    item.append(element("p", runRoles[run.role], "meta"), element("pre", run.text));
    const properties = element("dl");
    for (const [name, value] of describeRun(run)) {
      const property = element("div");
      property.append(element("dt", name), element("dd", value));
      properties.append(property);
    }
    item.append(properties);
    format.append(item);
  }
  return format;
}

function displaySide(side: Side, label: string, showFormat: boolean): HTMLElement {
  const panel = element("div", undefined, "side");
  panel.append(element("h4", label), element("p", "修订 " + side.revisionId, "meta"), element("p", displayLocation(side.location), "meta"));
  if (side.sourceRange) {
    const first = side.sourceRange.startLine + 1;
    const last = first + side.sourceRange.lineCount - 1;
    panel.append(element("p", first === last ? "第 " + first + " 行" : "第 " + first + "–" + last + " 行", "meta"));
  }
  if (side.snippet !== null) {
    panel.append(element("p", side.snippetTruncated ? "变更片段（已截断）" : "变更片段", "meta"), element("pre", side.snippet));
  }
  if (side.status === "available") {
    panel.append(element("p", side.truncated ? "原文上下文（已截断）" : "原文上下文", "meta"), element("pre", side.text || "（空文本）"));
  } else {
    const unavailable = side.status === "unsupported" ? "此位置的原文读取受限" : "此侧无可用原文";
    panel.append(element("p", side.reason ? unavailable + "（" + side.reason + "）" : unavailable, "meta"));
  }
  panel.append(displayFormat(side, showFormat));
  return panel;
}

export function renderReport(target: HTMLElement, report: ReviewReport): void {
  const pair = element("dl", undefined, "report-pair");
  for (const [name, value] of [
    ["文档 ID", report.pair.documentId],
    ["历史修订", report.pair.historicalRevisionId],
    ["报告对应的有效修订", report.pair.effectiveRevisionId],
  ]) pair.append(element("dt", name), element("dd", value));

  const metrics = element("p", "宿主发现 " + report.summary.totalChangeGroups + " 组变更 · 保留 " + report.sources.length +
    " 组来源 · 已完成 " + report.completedBatches + " / " + report.totalBatches + " 个分析批次", "metrics");
  const coverage = element("ul", undefined, "coverage-grid");
  for (const item of report.coverage.areas) coverage.append(element("li", areas[item.area] + " · " + coverageStatus[item.status]));
  const reportParts: Node[] = [pair, metrics, element("p", report.diffExhausted ?
    "插件已读取宿主返回的全部变更。审阅范围受比较覆盖和原文可用性限制。" :
    "只保留已读取的变更，宿主比较有截断或变更超出读取上限。", "muted")];
  const summary = report.summary;
  reportParts.push(element("p", "新增 " + summary.insertions + " · 删除 " + summary.deletions + " · 替换 " + summary.replacements +
    " · 移动 " + summary.moves + " · 格式 " + summary.formattingChanges + " · 表格 " + summary.tableChanges +
    " · 批注 " + summary.commentChanges + " · 其他 " + summary.otherChanges, "meta"));
  const scope = element("details");
  scope.append(element("summary", "比较覆盖范围"), coverage);
  for (const warning of report.warnings) {
    scope.append(element("p", warnings[warning], "meta"));
  }
  if (report.warnings.length) scope.open = true;
  reportParts.push(scope, element("h3", "审阅建议"));

  const facts = element("section");
  const sourceNodes = new Map<string, HTMLElement>();
  for (const source of report.sources) {
    const card = element("article", undefined, "source");
    card.dataset.testid = "review-source";
    card.dataset.sourceId = source.sourceId;
    card.tabIndex = -1;
    const sides = element("div", undefined, "sides");
    const showFormat = source.kind === "format";
    sides.append(displaySide(source.before, "历史修订", showFormat),
      displaySide(source.after, "报告对应的有效修订", showFormat));
    card.append(element("h4", source.sourceId + " · " + kinds[source.kind]),
      element("p", displayLocation(source.location) + " · " + confidences[source.confidence], "meta"), sides);
    facts.append(card);
    sourceNodes.set(source.sourceId, card);
  }
  for (const suggestion of report.suggestions) {
    const card = element("article", undefined, "suggestion");
    card.dataset.testid = "review-suggestion";
    card.dataset.sourceId = suggestion.sourceId;
    const link = element("button", "查看来源 " + suggestion.sourceId);
    link.type = "button";
    link.dataset.testid = "review-source-link";
    link.dataset.sourceId = suggestion.sourceId;
    link.addEventListener("click", () => {
      const source = sourceNodes.get(suggestion.sourceId);
      source?.focus();
      source?.scrollIntoView({ block: "nearest" });
    });
    card.append(element("h4", suggestion.title), element("p", suggestion.detail), link);
    reportParts.push(card);
  }
  if (report.suggestions.length === 0) {
    const empty = report.completedBatches === 0 ? "暂无已完成分析批次。" : "已完成的分析批次未返回建议。";
    reportParts.push(element("p", empty, "muted"));
  }
  reportParts.push(element("h3", "确定性变更及来源"), facts);
  if (report.sources.length === 0) reportParts.push(element("p", "当前报告没有记录变更来源。", "muted"));
  target.replaceChildren(...reportParts);
}
