using System.Text.Json;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

namespace VibeTable.Desktop.Services;

/// <summary>Trusted native picker. The plugin never receives the workspace catalog.</summary>
internal sealed class NativePluginModelWindow : Window
{
    private sealed record Choice(string Id, string Label) { public override string ToString() => Label; }
    private readonly StackPanel _body = new() { Margin = new Thickness(20) };
    private readonly StackPanel _buttons = new() { Margin = new Thickness(20, 0, 20, 12) };
    private readonly Dictionary<string, ComboBox> _tables = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Dictionary<string, ComboBox>> _fields = new(StringComparer.Ordinal);
    internal JsonElement? Mappings { get; private set; }

    private NativePluginModelWindow(string title)
    {
        Title = title; Width = 680; Height = 620; MinWidth = 520; MinHeight = 380;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        AutomationProperties.SetAutomationId(this, "PluginModelWindow");
        var layout = new DockPanel(); DockPanel.SetDock(_buttons, Dock.Bottom); layout.Children.Add(_buttons);
        layout.Children.Add(new ScrollViewer { Content = _body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto }); Content = layout;
    }

    internal static async Task<JsonElement?> ChooseMappingAsync(JsonElement catalog,
        Func<string, string, CancellationToken, Task<JsonElement>> readFields, CancellationToken token)
    {
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(token);
        return await ShowAsync(() => CreateMappingWindow(catalog, readFields, lifetime), token);
    }

    internal static NativePluginModelWindow CreateMappingWindow(JsonElement catalog,
        Func<string, string, CancellationToken, Task<JsonElement>> readFields, CancellationTokenSource lifetime)
    {
        var window = new NativePluginModelWindow("映射插件数据模型");
        window.Closed += (_, _) => lifetime.Cancel();
        window.Line("请审查已选目标。优先保留原绑定，其余按唯一名称和兼容类型建议；留空项需手动选择。可在预览前改选。");
        var loaded = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        var suggestedRelations = new Dictionary<ComboBox, Choice>();
        JsonElement entities = catalog.GetProperty("model").GetProperty("entities");
        JsonElement prior = catalog.TryGetProperty("bindings", out var bound) ? bound : default;
        if (catalog.TryGetProperty("diagnostics", out var diagnostics))
            foreach (var diagnostic in diagnostics.EnumerateArray())
                window.Line("原绑定失效：" + DiagnosticText(diagnostic, prior));
        var feedback = new TextBlock { TextWrapping = TextWrapping.Wrap };
        AutomationProperties.SetAutomationId(feedback, "PluginModelMappingFeedback");
        AutomationProperties.SetLiveSetting(feedback, AutomationLiveSetting.Polite);
        window._buttons.Children.Add(feedback);
        void Missing(ComboBox selector, string message)
        {
            feedback.Text = message;
            selector.BringIntoView();
            selector.Focus();
        }
        bool updatingSuggestions = false;
        string? Known(string entityKey, string fieldKey, JsonElement schema)
        {
            if (prior.ValueKind == JsonValueKind.Object && prior.TryGetProperty(entityKey, out var binding)
                && binding.GetProperty("tableId").GetString() == schema.GetProperty("tableId").GetString()
                && binding.GetProperty("fields").TryGetProperty(fieldKey, out var field)) return field.GetString();
            return null;
        }
        static Choice? Option(ComboBox combo, string? id) => combo.Items.Cast<Choice>().FirstOrDefault(item => item.Id == id);
        void SuggestFields()
        {
            if (updatingSuggestions) return;
            updatingSuggestions = true;
            try
            {
                foreach (var (combo, previousSuggestion) in suggestedRelations)
                    if (Equals(combo.SelectedItem, previousSuggestion)) combo.SelectedItem = null;
                suggestedRelations.Clear();
                foreach (var entity in entities.EnumerateArray())
                {
                    string key = entity.GetProperty("key").GetString()!;
                    if (!loaded.TryGetValue(key, out var schema)) continue;
                    var declarations = entity.GetProperty("fields").EnumerateArray().ToArray();
                    foreach (var declaration in declarations)
                    {
                        string fieldKey = declaration.GetProperty("key").GetString()!;
                        var combo = window._fields[key][fieldKey];
                        string? known = Known(key, fieldKey, schema);
                        if (!declaration.TryGetProperty("relation", out var relation))
                        {
                            if (combo.SelectedItem is not null) continue;
                            string? type = declaration.GetProperty("type").GetString();
                            var candidates = schema.GetProperty("fields").EnumerateArray().Where(actual =>
                                Compatible(declaration, actual)).ToArray();
                            combo.SelectedItem = Option(combo, SuggestedId(declaration, candidates, "fieldId", known,
                                declarations.Count(d => d.GetProperty("type").GetString() == type) == 1));
                            continue;
                        }
                        string target = relation.GetProperty("entity").GetString()!;
                        string reciprocal = relation.GetProperty("field").GetString()!;
                        if (string.CompareOrdinal(key + "." + fieldKey, target + "." + reciprocal) > 0 || !loaded.TryGetValue(target, out var other)) continue;
                        var reverse = entities.EnumerateArray().First(e => e.GetProperty("key").GetString() == target)
                            .GetProperty("fields").EnumerateArray().First(d => d.GetProperty("key").GetString() == reciprocal);
                        var reverseCombo = window._fields[target][reciprocal];
                        var pair = SuggestRelationPair(declaration, schema, known, (combo.SelectedItem as Choice)?.Id,
                            reverse, other, Known(target, reciprocal, other), (reverseCombo.SelectedItem as Choice)?.Id);
                        if (pair is not { } match) continue;
                        foreach (var (box, id) in new[] { (combo, match.Left), (reverseCombo, match.Right) })
                            if (box.SelectedItem is null && Option(box, id) is { } selected)
                            {
                                box.SelectedItem = selected;
                                suggestedRelations[box] = selected;
                            }
                    }
                }
            }
            finally { updatingSuggestions = false; }
        }
        JsonElement[] tables = catalog.GetProperty("tables").EnumerateArray().Select(t => t.Clone()).ToArray();
        if (tables.Length == 0) feedback.Text = "当前工作区没有可映射的表，请取消配置。";
        foreach (var entity in entities.EnumerateArray())
        {
            string key = entity.GetProperty("key").GetString()!;
            window.Line(entity.GetProperty("label").GetString()!);
            var table = new ComboBox { Margin = new Thickness(0, 4, 0, 8), MinHeight = 30 };
            AutomationProperties.SetAutomationId(table, $"PluginModelTable_{key}");
            foreach (var candidate in tables) table.Items.Add(new Choice(candidate.GetProperty("tableId").GetString()!, candidate.GetProperty("displayName").GetString()!));
            window._tables[key] = table; window._body.Children.Add(table);
            var fields = new Dictionary<string, ComboBox>(StringComparer.Ordinal);
            foreach (var field in entity.GetProperty("fields").EnumerateArray())
            {
                string fieldKey = field.GetProperty("key").GetString()!;
                window.Line($"{field.GetProperty("label").GetString()} · {TypeLabel(field)}");
                var choice = new ComboBox { Margin = new Thickness(12, 2, 0, 8), MinHeight = 28 };
                AutomationProperties.SetAutomationId(choice, $"PluginModelField_{key}_{fieldKey}");
                fields[fieldKey] = choice; window._body.Children.Add(choice);
                choice.SelectionChanged += (_, _) =>
                {
                    feedback.Text = "";
                    if (field.TryGetProperty("relation", out _)) SuggestFields();
                };
            }
            window._fields[key] = fields;
            var error = new TextBlock { TextWrapping = TextWrapping.Wrap };
            window._body.Children.Add(error);
            int selectionVersion = 0;
            table.SelectionChanged += async (_, _) =>
            {
                feedback.Text = "";
                int version = ++selectionVersion;
                loaded.Remove(key);
                foreach (var field in fields.Values) { suggestedRelations.Remove(field); field.Items.Clear(); }
                SuggestFields();
                error.Text = "";
                if (table.SelectedItem is not Choice selected) return;
                table.IsEnabled = false;
                try
                {
                    var summary = tables.First(t => t.GetProperty("tableId").GetString() == selected.Id);
                    var schema = await readFields(selected.Id, summary.GetProperty("schemaRevision").GetString()!, lifetime.Token);
                    if (lifetime.IsCancellationRequested || version != selectionVersion) return;
                    var missing = new List<string>();
                    foreach (var declaration in entity.GetProperty("fields").EnumerateArray())
                    {
                        string fieldKey = declaration.GetProperty("key").GetString()!;
                        var selector = fields[fieldKey];
                        foreach (var actual in schema.GetProperty("fields").EnumerateArray().Where(f => Compatible(declaration, f)))
                            selector.Items.Add(new Choice(actual.GetProperty("fieldId").GetString()!, $"{actual.GetProperty("displayName").GetString()} · {actual.GetProperty("logicalType").GetString()}"));
                        if (selector.Items.Count == 0) missing.Add(key + "." + fieldKey);
                    }
                    loaded[key] = schema;
                    if (missing.Count != 0) error.Text = $"当前表没有兼容字段：{string.Join("、", missing)}。可改选表或取消。";
                    SuggestFields();
                }
                catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
                catch (Exception)
                {
                    if (version != selectionVersion) return;
                    loaded.Remove(key);
                    foreach (var field in fields.Values) field.Items.Clear();
                    error.Text = $"{key} → {selected.Id} 的字段目录读取失败或结构已变化，请关闭后重新配置。";
                }
                finally { if (version == selectionVersion) table.IsEnabled = true; }
            };
            string? previousTable = prior.ValueKind == JsonValueKind.Object && prior.TryGetProperty(key, out var previousBinding)
                ? previousBinding.GetProperty("tableId").GetString() : null;
            string? suggested = SuggestedId(entity, tables, "tableId", previousTable);
            table.SelectedItem = table.Items.Cast<Choice>().FirstOrDefault(item => item.Id == suggested);
        }
        window.Button("取消", "plugin-model-cancel", () => window.DialogResult = false);
        window.Loaded += (_, _) => window._tables.Values.FirstOrDefault()?.Focus();
        window.Button("检查映射并预览", "plugin-model-preview", () =>
        {
            var mappings = new Dictionary<string, object>(StringComparer.Ordinal);
            foreach (var (entity, table) in window._tables)
            {
                if (table.SelectedItem is not Choice selected)
                {
                    Missing(table, table.Items.Count == 0 ? $"{entity} 没有可映射的表，请取消配置。" : $"请为 {entity} 选择表。");
                    return;
                }
                foreach (var (key, field) in window._fields[entity])
                {
                    if (field.SelectedItem is Choice) continue;
                    string path = entity + "." + key;
                    string message = !table.IsEnabled ? $"{path} 的字段目录正在读取，请稍后预览。"
                        : !loaded.ContainsKey(entity) ? $"{path} 的字段目录读取失败，请重新选择表或取消。"
                        : field.Items.Count == 0 ? $"{path} 在当前表中没有兼容字段，请改选表或取消。"
                        : $"请为 {path} 选择字段。";
                    Missing(field, message);
                    return;
                }
                mappings[entity] = new { tableId = selected.Id, fields = window._fields[entity].ToDictionary(pair => pair.Key, pair => ((Choice)pair.Value.SelectedItem).Id) };
            }
            window.Mappings = JsonSerializer.SerializeToElement(mappings); window.DialogResult = true;
        });
        return window;
    }

    internal static async Task<bool> ConfirmAsync(JsonElement preview, CancellationToken token)
    {
        JsonElement? confirmed = await ShowAsync(() =>
        {
            var window = new NativePluginModelWindow("确认插件数据模型精确计划");
            bool blocked = preview.GetProperty("diagnostics").GetArrayLength() > 0;
            window.Line("模型配置完成后才会授予权限。展开各表可核对字段映射。已有业务值及用户扩展字段会保留，中断后可查询已完成范围。");
            if (preview.TryGetProperty("changes", out var changes))
            {
                window.Line("以下绑定会被替换。宿主复核两端表的数据历史和已登记规则；提交仅保存新绑定。");
                foreach (var change in changes.EnumerateArray())
                    window.Line($"{change.GetProperty("path").GetString()}：{change.GetProperty("oldTableId").GetString()}/{change.GetProperty("oldFieldId").GetString()} → {change.GetProperty("newTableId").GetString()}/{change.GetProperty("newFieldId").GetString()} · {(change.GetProperty("relation").GetBoolean() ? "双向关系" : "标量字段")}");
                if (!blocked) window.Line("受影响的表均无记录和写入历史，未触及已登记规则依赖。");
            }
            var bindings = preview.GetProperty("bindings");
            foreach (var diagnostic in preview.GetProperty("diagnostics").EnumerateArray())
            {
                window.Line("拒绝：" + DiagnosticText(diagnostic, bindings));
            }
            foreach (var entity in preview.GetProperty("model").GetProperty("entities").EnumerateArray())
            {
                string key = entity.GetProperty("key").GetString()!;
                string target = bindings.TryGetProperty(key, out var binding) ? binding.GetProperty("tableId").GetString()! : "尚未选择";
                string operations = string.Join("、", entity.GetProperty("operations").EnumerateArray()
                    .Select(op => OperationLabel(op.GetString()!)));
                var fields = entity.GetProperty("fields");
                var details = new List<string>();
                foreach (var field in fields.EnumerateArray())
                {
                    string fieldKey = field.GetProperty("key").GetString()!;
                    string mapped = binding.ValueKind == JsonValueKind.Object && binding.GetProperty("fields").TryGetProperty(fieldKey, out var id) ? id.GetString()! : "新建";
                    details.Add($"{field.GetProperty("label").GetString()} · {TypeLabel(field)} → {mapped}");
                }
                window._body.Children.Add(new Expander
                {
                    Margin = new Thickness(0, 8, 0, 4),
                    Header = new TextBlock
                    {
                        Text = $"{entity.GetProperty("label").GetString()} → {target} · {details.Count} 个字段\n允许操作：{operations}",
                        TextWrapping = TextWrapping.Wrap,
                    },
                    Content = new TextBlock
                    {
                        Text = string.Join(Environment.NewLine, details),
                        TextWrapping = TextWrapping.Wrap,
                        Margin = new Thickness(24, 6, 0, 4),
                    },
                });
            }
            if (!blocked) window.Button("确认此精确计划", "plugin-model-confirm", () => { window.Mappings = JsonSerializer.SerializeToElement(true); window.DialogResult = true; });
            window.Button(blocked ? "关闭诊断" : "取消", "plugin-model-cancel", () => window.DialogResult = false);
            return window;
        }, token);
        return confirmed is not null;
    }

    internal static (string Left, string Right)? SuggestRelationPair(
        JsonElement left, JsonElement leftSchema, string? knownLeft, string? manualLeft,
        JsonElement right, JsonElement rightSchema, string? knownRight, string? manualRight)
    {
        static JsonElement[] Candidates(JsonElement field, JsonElement schema, JsonElement other) =>
            schema.GetProperty("fields").EnumerateArray().Where(f => f.GetProperty("logicalType").GetString() == "relation"
                && f.GetProperty("targetTableId").GetString() == other.GetProperty("tableId").GetString()
                && f.GetProperty("cardinality").GetString() == field.GetProperty("relation").GetProperty("cardinality").GetString()).ToArray();
        var a = Candidates(left, leftSchema, rightSchema);
        var b = Candidates(right, rightSchema, leftSchema);
        var pairs = (from x in a
                     join y in b on x.GetProperty("reciprocalFieldId").GetString() equals y.GetProperty("fieldId").GetString()
                     let l = x.GetProperty("fieldId").GetString()!
                     let r = y.GetProperty("fieldId").GetString()!
                     where y.GetProperty("reciprocalFieldId").GetString() == l
                     select (Left: l, Right: r)).ToArray();
        string? lChoice = manualLeft, rChoice = manualRight;
        if (lChoice is null && rChoice is null)
        {
            lChoice = SuggestedId(left, a, "fieldId", knownLeft);
            rChoice = SuggestedId(right, b, "fieldId", knownRight);
            if (knownLeft is not null && lChoice is null || knownRight is not null && rChoice is null) return null;
        }
        if (lChoice is null && rChoice is null) return null;
        var matches = pairs.Where(p => (lChoice is null || p.Left == lChoice) && (rChoice is null || p.Right == rChoice)).ToArray();
        return matches.Length == 1 ? matches[0] : null;
    }

    internal static string? SuggestedId(JsonElement logical, JsonElement[] candidates, string idKey, string? previous, bool uniqueType = false)
    {
        if (previous is not null) return candidates.Any(c => c.GetProperty(idKey).GetString() == previous) ? previous : null;
        string label = logical.GetProperty("label").GetString()!;
        string key = logical.GetProperty("key").GetString()!;
        var named = candidates.Where(c => c.GetProperty("displayName").GetString() is string name
            && (name.Equals(label, StringComparison.OrdinalIgnoreCase) || name.Equals(key, StringComparison.OrdinalIgnoreCase))).ToArray();
        if (named.Length == 1) return named[0].GetProperty(idKey).GetString();
        return uniqueType && named.Length == 0 && candidates.Length == 1 ? candidates[0].GetProperty(idKey).GetString() : null;
    }

    private void Line(string text) => _body.Children.Add(new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 4) });
    private void Button(string text, string id, Action action)
    {
        var button = new Button { Content = text, MinHeight = 34, Margin = new Thickness(0, 12, 0, 0) };
        AutomationProperties.SetAutomationId(button, id); button.Click += (_, _) => action(); _buttons.Children.Add(button);
    }
    private static string DiagnosticText(JsonElement diagnostic, JsonElement bindings)
    {
        string path = diagnostic.GetProperty("path").GetString()!;
        var keys = path.Split('.', 2);
        string target = "";
        if (bindings.ValueKind == JsonValueKind.Object && bindings.TryGetProperty(keys[0], out var binding))
        {
            target = " → " + binding.GetProperty("tableId").GetString();
            if (keys.Length == 2 && binding.GetProperty("fields").TryGetProperty(keys[1], out var field))
                target += "/" + field.GetString();
        }
        return $"{path}{target} — {DiagnosticLabel(diagnostic.GetProperty("code").GetString()!)}";
    }

    internal static bool Compatible(JsonElement declaration, JsonElement candidate) =>
        declaration.GetProperty("type").GetString() == candidate.GetProperty("logicalType").GetString()
        && (!declaration.TryGetProperty("precision", out var precision) || candidate.GetProperty("precision").GetString() == precision.GetString())
        && (!declaration.TryGetProperty("file", out var policy) || candidate.TryGetProperty("file", out var file)
            && file.GetProperty("thumbs").GetArrayLength() == 0
            && file.GetProperty("maxFiles").GetInt32() == policy.GetProperty("maxFiles").GetInt32()
            && file.GetProperty("maxBytesPerFile").GetInt64() == policy.GetProperty("maxBytesPerFile").GetInt64()
            && JsonElement.DeepEquals(file.GetProperty("allowedMimeTypes"), policy.GetProperty("allowedMimeTypes")))
        && (!declaration.TryGetProperty("relation", out var relation) || candidate.GetProperty("cardinality").GetString() == relation.GetProperty("cardinality").GetString());

    private static string TypeLabel(JsonElement field)
    {
        string type = field.GetProperty("type").GetString()!;
        if (field.TryGetProperty("file", out var policy))
            type += $"（签发归档，限 1 份，最多 {policy.GetProperty("maxBytesPerFile").GetInt64()} 字节，{policy.GetProperty("allowedMimeTypes")[0].GetString()}）";
        if (field.TryGetProperty("precision", out var precision)) type += precision.GetString() == "integer" ? "（整数）" : "（64 位浮点）";
        if (field.TryGetProperty("relation", out var relation)) type += $" → {relation.GetProperty("entity").GetString()}.{relation.GetProperty("field").GetString()}（{relation.GetProperty("cardinality").GetString()}）";
        return type;
    }
    private static string OperationLabel(string value) => value switch { "read" => "读取", "query" => "查询", "create" => "新增记录", "update" => "修改记录", "delete" => "删除记录", _ => value };
    private static string DiagnosticLabel(string code) => code switch
    {
        "plugin_model_history_present" => "原表或目标表已有记录或写入历史",
        "plugin_model_history_unknown" => "无法核实原表历史",
        "plugin_model_relation_protected" => "原目标或新目标已用于现有关系",
        "plugin_model_rule_protected" => "原目标或新目标受已登记事务规则保护",
        "plugin_model_field_missing" => "原字段不存在或物理标识已变化",
        "plugin_model_table_missing" => "原表不存在或物理标识已变化",
        "plugin_model_field_access_denied" => "字段不可访问",
        "plugin_model_file_policy_mismatch" => "归档文件的数量、大小、类型或访问策略不兼容",
        "plugin_model_precision_loss" => "数字精度不兼容，禁止自动转换或舍入",
        "plugin_model_type_mismatch" => "字段类型不兼容",
        "plugin_model_relation_mismatch" => "关联两端、基数或登记信息不一致",
        "plugin_model_name_conflict" => "名称与现有对象冲突，请手动映射",
        "plugin_model_mapping_required" => "必须选择已有对象",
        "plugin_model_duplicate_mapping" => "多个逻辑对象不能映射到同一对象",
        "plugin_plan_stale" => "表结构在确认后发生变化，旧计划已失效；已完成部分仍保留",
        _ => code,
    };
    private static async Task<JsonElement?> ShowAsync(Func<NativePluginModelWindow> create, CancellationToken token)
    {
        var application = Application.Current ?? throw new PluginSurfacePolicyException("plugin_api_unsupported", "原生模型窗口不可用。");
        return await application.Dispatcher.InvokeAsync(() =>
        {
            token.ThrowIfCancellationRequested();
            var window = create(); if (application.MainWindow is { IsVisible: true } owner) window.Owner = owner;
            using var registration = token.Register(() => window.Dispatcher.BeginInvoke(() => { if (window.IsVisible) window.Close(); }));
            bool? result = window.ShowDialog(); token.ThrowIfCancellationRequested();
            return result == true ? window.Mappings : null;
        });
    }
}
