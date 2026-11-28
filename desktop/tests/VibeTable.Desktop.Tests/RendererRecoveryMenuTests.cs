using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Threading;
using VibeTable.Desktop.Services;
using VibeTable.Desktop.ViewModels;

namespace VibeTable.Desktop.Tests;

[TestClass]
public class RendererRecoveryMenuTests
{
    [STATestMethod]
    public void ClosingTheWindowDisposesTheMenuAfterItsHwndSourceWasDestroyed()
    {
        var window = new Window();
        IntPtr hwnd = new WindowInteropHelper(window).EnsureHandle();
        var source = HwndSource.FromHwnd(hwnd)!;
        var command = new RelayCommand(() => Assert.Fail("a closing window cannot start recovery"));
        var recovery = new RendererRecoveryMenu(source, command);
        bool closed = false;
        window.Closed += (_, _) =>
        {
            recovery.Dispose();
            closed = true;
        };
        window.Close();
        Assert.IsTrue(closed);
        recovery.Dispose();
        command.RaiseCanExecuteChanged();
    }

    [STATestMethod]
    public void WindowMenuUsesTheExistingRecoveryGateAndDetachesOnDispose()
    {
        var window = new Window();
        IntPtr hwnd = new WindowInteropHelper(window).EnsureHandle();
        var source = HwndSource.FromHwnd(hwnd)!;
        bool enabled = false;
        int calls = 0;
        var command = new RelayCommand(() => calls++, () => enabled);
        using var recovery = new RendererRecoveryMenu(source, command);
        try
        {
            IntPtr menu = GetSystemMenu(hwnd, false);
            var label = new StringBuilder(100);
            Assert.IsTrue(GetMenuStringW(menu, RendererRecoveryMenu.CommandId, label, label.Capacity, 0) > 0);
            Assert.AreEqual(RendererRecoveryMenu.Label, label.ToString());
            Assert.AreEqual(1u, GetMenuState(menu, RendererRecoveryMenu.CommandId, 0) & 1);
            SendMessageW(hwnd, 0x0112, (IntPtr)RendererRecoveryMenu.CommandId, IntPtr.Zero);
            PumpDispatcher();
            Assert.AreEqual(0, calls, "a disabled recovery cannot be invoked through a native message");

            enabled = true;
            command.RaiseCanExecuteChanged();
            Assert.AreEqual(0u, GetMenuState(menu, RendererRecoveryMenu.CommandId, 0) & 1);
            SendMessageW(hwnd, 0x0112, (IntPtr)RendererRecoveryMenu.CommandId, IntPtr.Zero);
            Assert.AreEqual(0, calls, "recovery must leave the menu callback stack before replacing WebView");
            PumpDispatcher();
            Assert.AreEqual(1, calls);

            recovery.Dispose();
            Assert.AreEqual(uint.MaxValue, GetMenuState(menu, RendererRecoveryMenu.CommandId, 0));
            SendMessageW(hwnd, 0x0112, (IntPtr)RendererRecoveryMenu.CommandId, IntPtr.Zero);
            PumpDispatcher();
            Assert.AreEqual(1, calls, "the window hook was removed");
        }
        finally
        {
            recovery.Dispose();
            window.Close();
        }
    }

    [STATestMethod]
    public void GitHubAuthorizationEntryRoutesOnlyItsOwnAlignedCommandAlongsideRecovery()
    {
        var window = new Window();
        IntPtr hwnd = new WindowInteropHelper(window).EnsureHandle();
        var source = HwndSource.FromHwnd(hwnd)!;
        int recoveryCalls = 0;
        int authorizationCalls = 0;
        using var recovery = new RendererRecoveryMenu(source, new RelayCommand(() => recoveryCalls++, () => true));
        using var authorization = new NativeSystemMenuEntry(
            source,
            NativeSystemMenuEntry.GitHubAuthorizationCommandId,
            NativeSystemMenuEntry.GitHubAuthorizationLabel,
            () => authorizationCalls++);
        try
        {
            IntPtr menu = GetSystemMenu(hwnd, false);
            var label = new StringBuilder(100);

            // WM_SYSCOMMAND reports the id OR-ed with accelerator/mouse flag bits in
            // its low nibble. Take the ids from the live entries and menu, not from
            // constants, so the routing rules below are checked as they run.
            uint authorizationId = authorization.CommandId;
            uint recoveryId = RendererRecoveryMenu.CommandId;
            Assert.AreNotEqual(recoveryId, authorizationId);
            Assert.IsTrue(NativeSystemMenuEntry.IsRoutableCommandId(authorizationId));
            Assert.AreNotEqual(uint.MaxValue, GetMenuState(menu, recoveryId, 0), "the recovery entry is installed");
            Assert.AreNotEqual(uint.MaxValue, GetMenuState(menu, authorizationId, 0), "the authorization entry is installed");
            foreach (uint flags in new[] { 0u, 1u, 2u, 4u, 8u, 0xFu })
            {
                IntPtr authorizationWParam = (IntPtr)(long)(authorizationId | flags);
                IntPtr recoveryWParam = (IntPtr)(long)(recoveryId | flags);
                Assert.IsTrue(NativeSystemMenuEntry.IsCommand(authorizationWParam, authorizationId), "low-nibble flag bits must not hide the entry");
                Assert.IsFalse(NativeSystemMenuEntry.IsCommand(authorizationWParam, recoveryId), "one wParam must not address both entries");
                Assert.IsTrue(NativeSystemMenuEntry.IsCommand(recoveryWParam, recoveryId));
                Assert.IsFalse(NativeSystemMenuEntry.IsCommand(recoveryWParam, authorizationId));
            }
            // Regression: the first cut used 0x1001, which the 0xFFF0 mask turns into the
            // recovery command, so the authorization entry could never trigger.
            uint formerUnalignedId = recoveryId + 1;
            Assert.IsFalse(NativeSystemMenuEntry.IsRoutableCommandId(formerUnalignedId));
            Assert.IsTrue(NativeSystemMenuEntry.IsCommand((IntPtr)(long)formerUnalignedId, recoveryId), "0x1001 masks onto recovery");

            Assert.IsTrue(GetMenuStringW(menu, NativeSystemMenuEntry.GitHubAuthorizationCommandId, label, label.Capacity, 0) > 0);
            Assert.AreEqual(NativeSystemMenuEntry.GitHubAuthorizationLabel, label.ToString());
            Assert.AreEqual(0u, GetMenuState(menu, NativeSystemMenuEntry.GitHubAuthorizationCommandId, 0) & 3, "enabled by default");
            Assert.IsTrue(GetMenuStringW(menu, RendererRecoveryMenu.CommandId, label, label.Capacity, 0) > 0);
            Assert.AreEqual(RendererRecoveryMenu.Label, label.ToString());

            // Alt+Space → the entry: the bare id, and the id with low-nibble flag bits.
            SendMessageW(hwnd, 0x0112, (IntPtr)NativeSystemMenuEntry.GitHubAuthorizationCommandId, IntPtr.Zero);
            SendMessageW(hwnd, 0x0112, (IntPtr)(NativeSystemMenuEntry.GitHubAuthorizationCommandId | 0xF), IntPtr.Zero);
            // The recovery command (with flag bits) and an unknown aligned id must not reach it.
            SendMessageW(hwnd, 0x0112, (IntPtr)(RendererRecoveryMenu.CommandId | 0xF), IntPtr.Zero);
            SendMessageW(hwnd, 0x0112, (IntPtr)0x1020, IntPtr.Zero);
            Assert.AreEqual(0, authorizationCalls, "the action must leave the native menu callback stack first");
            PumpDispatcher();
            Assert.AreEqual(2, authorizationCalls, "the bare id and the id with low-nibble flags both route to the entry");
            Assert.AreEqual(1, recoveryCalls, "the recovery entry keeps its own command id");

            authorization.Dispose();
            Assert.AreEqual(uint.MaxValue, GetMenuState(menu, NativeSystemMenuEntry.GitHubAuthorizationCommandId, 0));
            SendMessageW(hwnd, 0x0112, (IntPtr)NativeSystemMenuEntry.GitHubAuthorizationCommandId, IntPtr.Zero);
            PumpDispatcher();
            Assert.AreEqual(2, authorizationCalls, "the hook was removed together with the entry");
            Assert.IsTrue(GetMenuStringW(menu, RendererRecoveryMenu.CommandId, label, label.Capacity, 0) > 0,
                "disposing one entry leaves the other intact");
            SendMessageW(hwnd, 0x0112, (IntPtr)RendererRecoveryMenu.CommandId, IntPtr.Zero);
            PumpDispatcher();
            Assert.AreEqual(2, recoveryCalls);
        }
        finally
        {
            recovery.Dispose();
            authorization.Dispose();
            window.Close();
        }
    }

    [STATestMethod]
    [DataRow(0x1001u)] // unaligned: would mask onto the recovery command
    [DataRow(0x1008u)]
    [DataRow(0xF000u)] // reserved by Windows
    public void UnalignedOrReservedCommandIdsAreRefusedBeforeTouchingTheMenu(uint commandId)
    {
        var window = new Window();
        IntPtr hwnd = new WindowInteropHelper(window).EnsureHandle();
        var source = HwndSource.FromHwnd(hwnd)!;
        try
        {
            IntPtr menu = GetSystemMenu(hwnd, false);
            uint item = commandId & 0xFFF0;
            uint originalState = GetMenuState(menu, item, 0);
            var originalLabel = new StringBuilder(100);
            GetMenuStringW(menu, item, originalLabel, originalLabel.Capacity, 0);
            Assert.ThrowsExactly<ArgumentOutOfRangeException>(
                () => new NativeSystemMenuEntry(source, commandId, "x", () => { }));
            var label = new StringBuilder(100);
            GetMenuStringW(menu, item, label, label.Capacity, 0);
            Assert.AreEqual(originalLabel.ToString(), label.ToString());
            Assert.AreEqual(originalState, GetMenuState(menu, item, 0));
        }
        finally
        {
            window.Close();
        }
    }

    private static void PumpDispatcher()
    {
        var frame = new DispatcherFrame();
        Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, () => frame.Continue = false);
        Dispatcher.PushFrame(frame);
    }

    [DllImport("user32.dll")]
    private static extern IntPtr GetSystemMenu(IntPtr hwnd, bool revert);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetMenuStringW(IntPtr menu, uint item, StringBuilder text, int maximum, uint flags);

    [DllImport("user32.dll")]
    private static extern uint GetMenuState(IntPtr menu, uint item, uint flags);

    [DllImport("user32.dll")]
    private static extern IntPtr SendMessageW(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
}
