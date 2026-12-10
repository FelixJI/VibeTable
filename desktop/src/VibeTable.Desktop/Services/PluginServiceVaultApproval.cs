using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;

namespace VibeTable.Desktop.Services;

internal static class PluginServiceVaultApproval
{
    internal static async Task<bool> ConfirmAsync(PluginSurfaceSession surface, string name, string origin, CancellationToken token)
    {
        var app = Application.Current ?? throw new PluginSurfacePolicyException("plugin_api_unsupported", "原生确认窗口不可用。");
        return await app.Dispatcher.InvokeAsync(() =>
        {
            token.ThrowIfCancellationRequested();
            var window = new Window
            {
                Title = "允许插件连接服务",
                Width = 520,
                MaxHeight = SystemParameters.WorkArea.Height,
                SizeToContent = SizeToContent.Height,
                WindowStartupLocation = WindowStartupLocation.CenterOwner,
                ShowInTaskbar = false,
            };
            if (app.MainWindow is { IsVisible: true } owner) window.Owner = owner;
            AutomationProperties.SetAutomationId(window, "PluginServiceApproval");
            var content = new StackPanel { Margin = new Thickness(22) };
            void Line(string text, string? automationId = null)
            {
                var line = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 6) };
                if (automationId is not null) AutomationProperties.SetAutomationId(line, automationId);
                content.Children.Add(line);
            }
            Line("允许后，此插件可在当前工作区向下列服务发送请求和为该服务保存的凭据。后续请求将直接执行。");
            Line("插件  " + surface.PluginId, "PluginServicePlugin");
            Line("工作区  " + surface.ProjectKey, "PluginServiceWorkspace");
            Line("服务名称  " + name);
            Line("服务地址");
            Line(origin, "PluginServiceOrigin");
            var buttons = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right };
            var cancel = new Button { Content = "取消", IsCancel = true, MinWidth = 75, Margin = new Thickness(0, 8, 8, 0) };
            var approve = new Button { Content = "允许连接", MinWidth = 90, Margin = new Thickness(0, 8, 0, 0) };
            AutomationProperties.SetAutomationId(cancel, "plugin-service-cancel");
            AutomationProperties.SetAutomationId(approve, "plugin-service-approve");
            approve.Click += (_, _) => window.DialogResult = true;
            window.Loaded += (_, _) => cancel.Focus();
            buttons.Children.Add(cancel);
            buttons.Children.Add(approve);
            content.Children.Add(buttons);
            window.Content = new ScrollViewer { Content = content, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
            using var registration = token.Register(() =>
                window.Dispatcher.BeginInvoke(() => { if (window.IsVisible) window.Close(); }));
            bool approved = window.ShowDialog() == true;
            token.ThrowIfCancellationRequested();
            return approved;
        });
    }
}
