/** Normalize independent capability declarations for upgrade comparisons. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${[...new Set(value.map(canonical))].sort().join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Show the installation trust boundary alongside independent capabilities. */
export function permissionOverview(permissions: Readonly<Record<string, unknown>> = {}): string[] {
  const result = ["安装并启用后，插件可通过正式 API 读写当前工作区的普通业务数据，包括以后新增的表和字段。"];
  const verbs: Record<string, string> = { read: "读取", query: "查询", create: "新增", update: "修改", delete: "删除", write: "写入" };
  if (Array.isArray(permissions.files) && permissions.files.length) {
    result.push(`文件操作 · ${permissions.files.map(item => typeof item === "string" ? item : canonical(item)).join("、")}`);
  }
  const network = permissions.network;
  if (network && typeof network === "object" && "domains" in network && Array.isArray(network.domains)
    && network.domains.length && "methods" in network && Array.isArray(network.methods)) {
    result.push(`访问网络 · ${network.domains.join("、")} · ${network.methods.join("、")}`);
  }
  const protection = permissions.fieldProtection;
  if (protection && typeof protection === "object" && "fields" in protection && Array.isArray(protection.fields)) {
    result.push(`字段写保护建议 · ${protection.fields.length} 个字段，启用后仅所属插件可写入`);
  }
  if (permissions.privateStorage === true) result.push("保存插件专属数据");
  if (permissions.model && typeof permissions.model === "object" && "entities" in permissions.model
    && Array.isArray(permissions.model.entities)) {
    const operations = new Set<string>();
    for (const entity of permissions.model.entities) {
      if (entity && typeof entity.label === "string" && Array.isArray(entity.fields) && Array.isArray(entity.operations)) {
        for (const op of entity.operations) operations.add(verbs[op] ?? op);
      }
    }
    if (operations.size) result.push(`数据模型 · ${permissions.model.entities.length} 个实体 · ${[...operations].join("、")}`);
  }
  return result;
}

export function permissionDeclarations(permissions: Readonly<Record<string, unknown>> = {}): string[] {
  const declarations = Object.entries(permissions).flatMap(([kind, value]) => {
    if (kind === "data" || value === false || value === null || value === undefined) return [];
    if (kind === "model") return [modelDeclaration(value)];
    const items = Array.isArray(value) ? value : [value];
    return items.map(item => `${kind}:${typeof item === "object" && item !== null ? canonical(item) : String(item)}`);
  });
  return [...new Set(declarations)].sort();
}

function modelDeclaration(value: unknown): string {
  const object = (item: unknown): Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
  const model = object(value);
  if (model.contract !== "vibetable.plugin-model.v1" || !Array.isArray(model.entities)) return `model:${canonical(value)}`;
  const operationNames: Record<string, string> = { read: "读取", query: "查询", create: "新增记录", update: "修改记录", delete: "删除记录" };
  const entities = model.entities.map(item => {
    const entity = object(item);
    const operations = Array.isArray(entity.operations) ? [...entity.operations].sort().map(op => operationNames[String(op)] ?? String(op)).join("、") : "无";
    const fields = Array.isArray(entity.fields) ? entity.fields.map(item => {
      const field = object(item); const relation = object(field.relation);
      const precision = field.precision === "integer" ? "整数" : field.precision === "float64" ? "64位浮点" : "";
      const target = field.relation ? ` → ${String(relation.entity)}.${String(relation.field)}（${String(relation.cardinality)}）` : "";
      return `${String(field.label)}(${String(field.key)}):${String(field.type)}${precision ? `/${precision}` : ""}${target}`;
    }).sort().join("；") : "无";
    return `${String(entity.label)}(${String(entity.key)}) [${operations}] {${fields}}`;
  }).sort();
  return `数据模型 ${String(model.modelId)} v${String(model.version)}：${entities.join(" / ")}。初始化或变更表与字段的映射需原生确认。`;
}
