using System;
using System.Windows.Input;
using System.Windows.Interop;

namespace VibeTable.Desktop.Services;

/// <summary>A native window-menu escape hatch that remains usable when the renderer hangs.</summary>
internal sealed class RendererRecoveryMenu : IDisposable
{
    internal const uint CommandId = NativeSystemMenuEntry.RecoveryCommandId;
    internal const string Label = "恢复界面(&U)";
    private readonly NativeSystemMenuEntry _entry;
    private readonly ICommand _command;

    public RendererRecoveryMenu(HwndSource source, ICommand command)
    {
        _command = command;
        // Throws before anything is subscribed when the menu cannot be created.
        _entry = new NativeSystemMenuEntry(source, CommandId, Label, Execute, UpdateEnabled);
        _command.CanExecuteChanged += OnCanExecuteChanged;
        UpdateEnabled();
    }

    private void OnCanExecuteChanged(object? sender, EventArgs args) => UpdateEnabled();

    private void UpdateEnabled() => _entry.SetEnabled(_command.CanExecute(null));

    private void Execute()
    {
        if (_command.CanExecute(null)) _command.Execute(null);
    }

    public void Dispose()
    {
        _command.CanExecuteChanged -= OnCanExecuteChanged;
        _entry.Dispose();
    }
}
