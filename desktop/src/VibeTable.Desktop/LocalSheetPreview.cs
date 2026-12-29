using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop;

/// <summary>Show a bounded sample across all columns without constructing an
/// editable grid or exposing the native source to WebView.</summary>
internal static class LocalSheetPreview
{
    internal static FrameworkElement Create(NativeSourceTable table, NativeSheetSample sample)
    {
        var panel = new StackPanel { Margin = new Thickness(0, 12, 0, 12) };
        panel.Children.Add(new TextBlock
        {
            Text = sample.Total == 0 ? "文件仅有表头，将创建空表" : $"数据预览 · 前 {sample.Rows.Length} 条记录",
            FontWeight = FontWeights.SemiBold,
        });
        var preview = new Grid();
        for (int row = 0; row <= sample.Rows.Length; ++row)
            preview.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        for (int column = 0; column <= table.Fields.Length; ++column)
        {
            preview.ColumnDefinitions.Add(new ColumnDefinition
            {
                Width = new GridLength(column == 0 ? 52 : 176),
            });
            AddCell(preview, 0, column, column == 0 ? "行" : table.Fields[column - 1].Name);
            for (int row = 1; row <= sample.Rows.Length; ++row)
                AddCell(preview, row, column, column == 0
                    ? (row + 1).ToString() : sample.Rows[row - 1][column - 1]);
        }
        var scroll = new ScrollViewer
        {
            Content = preview,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Disabled,
            Margin = new Thickness(0, 8, 0, 10),
        };
        AutomationProperties.SetAutomationId(scroll, "sheet-sample");
        panel.Children.Add(scroll);
        var rules = new TextBlock
        {
            Text = "首行作为列名，所有列都按文本导入。空单元格留空，预览中的 ↵ 表示换行。"
                + (sample.Sheet is null ? "" : "\n仅读取保存时选中的工作表。数值不保留显示格式，日期转为标准日期文本，布尔值转为 true 或 false。")
                + "\n确认后分批导入。中断时已提交的内容会保留，可在导入管理中查看结果。",
            TextWrapping = TextWrapping.Wrap,
        };
        AutomationProperties.SetAutomationId(rules, "sheet-rules");
        rules.SetResourceReference(TextBlock.ForegroundProperty, HostThemeResources.MutedTextBrushKey);
        panel.Children.Add(rules);
        return panel;
    }

    private static void AddCell(Grid grid, int row, int column, string? value)
    {
        // Bound the text sent to layout, never the values in the import plan.
        string? display = value;
        if (display is { Length: > 512 })
            display = display[..(char.IsHighSurrogate(display[511]) ? 511 : 512)] + "…";
        var cell = new TextBlock
        {
            Text = display?.ReplaceLineEndings(" ↵ ") ?? "",
            TextTrimming = TextTrimming.CharacterEllipsis,
            FontWeight = row == 0 ? FontWeights.SemiBold : FontWeights.Normal,
            ToolTip = display,
        };
        AutomationProperties.SetAutomationId(cell, $"sheet-cell-{row}-{column}");
        cell.SetResourceReference(TextBlock.ForegroundProperty, row == 0
            ? HostThemeResources.SurfaceTextBrushKey : HostThemeResources.WindowTextBrushKey);
        var box = new Border
        {
            Child = cell,
            BorderThickness = new Thickness(column == 0 ? 1 : 0, row == 0 ? 1 : 0, 1, 1),
            Padding = new Thickness(8, 6, 8, 6),
        };
        box.SetResourceReference(Border.BorderBrushProperty, HostThemeResources.SurfaceBorderBrushKey);
        if (row == 0) box.SetResourceReference(Border.BackgroundProperty, HostThemeResources.SurfaceBackgroundBrushKey);
        Grid.SetRow(box, row);
        Grid.SetColumn(box, column);
        grid.Children.Add(box);
    }
}
