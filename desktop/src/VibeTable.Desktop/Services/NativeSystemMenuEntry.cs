using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Windows.Interop;

namespace VibeTable.Desktop.Services;

/// <summary>
/// One command appended to the native window system menu (Alt+Space). This is
/// the single owner of the window-menu Win32 interop; <see cref="RendererRecoveryMenu"/>
/// and the GitHub private-release authorization entry both route through it.
/// Like the recovery entry it stays reachable while the renderer is hung, and
/// the callback runs on the UI thread after the native menu message unwinds.
/// </summary>
internal sealed class NativeSystemMenuEntry : IDisposable
{
    /// <summary>
    /// Window-menu command ids must be 16-aligned: WM_SYSCOMMAND reports the id
    /// OR-ed with accelerator/mouse flag bits in its low nibble, so an
    /// unaligned id such as 0x1001 can never match once masked. Windows reserves
    /// 0xF000 and above for its own system commands.
    /// </summary>
    internal const uint RecoveryCommandId = 0x1000;
    internal const uint GitHubAuthorizationCommandId = 0x1010;
    internal const string GitHubAuthorizationLabel = "授权 GitHub 私有插件仓库(&G)…";

    internal static bool IsRoutableCommandId(uint commandId) =>
        commandId < 0xF000 && (commandId & 0xF) == 0;

    /// <summary>True when a WM_SYSCOMMAND wParam addresses this entry.</summary>
    internal static bool IsCommand(IntPtr wParam, uint commandId) =>
        (wParam.ToInt64() & 0xFFF0) == commandId;

    private readonly HwndSource _source;
    private readonly Action _action;
    private readonly Action? _onMenuOpening;
    private readonly IntPtr _menu;
    private bool _disposed;

    public NativeSystemMenuEntry(
        HwndSource source,
        uint commandId,
        string label,
        Action action,
        Action? onMenuOpening = null)
    {
        if (!IsRoutableCommandId(commandId))
        {
            throw new ArgumentOutOfRangeException(nameof(commandId), commandId, "原生窗口菜单命令 ID 必须低于 0xF000 且按 16 对齐。");
        }
        _source = source ?? throw new ArgumentNullException(nameof(source));
        _action = action ?? throw new ArgumentNullException(nameof(action));
        _onMenuOpening = onMenuOpening;
        CommandId = commandId;
        _menu = GetSystemMenu(source.Handle, false);
        if (_menu == IntPtr.Zero || !AppendMenuW(_menu, 0, commandId, label ?? throw new ArgumentNullException(nameof(label))))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "无法添加原生窗口菜单项。");
        _source.AddHook(OnWindowMessage);
    }

    // The separator belongs to the window system menu for its entire lifetime.
    public static void BeginApplicationGroup(HwndSource source)
    {
        var menu = GetSystemMenu(source.Handle, false);
        if (menu != IntPtr.Zero)
            AppendMenuW(menu, 0x0800 /* MF_SEPARATOR */, 0, string.Empty);
    }

    public uint CommandId { get; }

    public void SetEnabled(bool enabled) => EnableMenuItem(_menu, CommandId, enabled ? 0u : 1u);

    private IntPtr OnWindowMessage(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (message == 0x0116 && wParam == _menu) _onMenuOpening?.Invoke(); // WM_INITMENU
        if (message == 0x0112 && IsCommand(wParam, CommandId)) // WM_SYSCOMMAND
        {
            handled = true;
            // Leave the native menu message stack before disposing/rebuilding
            // WebView2 or opening a modal dialog.
            _source.Dispatcher.BeginInvoke(() =>
            {
                if (!_disposed) _action();
            });
        }
        return IntPtr.Zero;
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        if (!_source.IsDisposed) _source.RemoveHook(OnWindowMessage);
        DeleteMenu(_menu, CommandId, 0);
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr GetSystemMenu(IntPtr hwnd, bool revert);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool AppendMenuW(IntPtr menu, uint flags, nuint item, string text);

    [DllImport("user32.dll")]
    private static extern uint EnableMenuItem(IntPtr menu, uint item, uint flags);

    [DllImport("user32.dll")]
    private static extern bool DeleteMenu(IntPtr menu, uint item, uint flags);
}
