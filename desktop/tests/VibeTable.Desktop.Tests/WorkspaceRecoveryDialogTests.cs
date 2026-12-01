using System.Runtime.ExceptionServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
[DoNotParallelize]
public sealed class WorkspaceRecoveryDialogTests
{
    [STATestMethod]
    public void NewRecoveryKeyRequiresAnExplicitSavedAcknowledgement()
    {
        InteractWithDialog("保存工作区恢复密钥", window =>
        {
            var controls = ((StackPanel)window.Content).Children;
            var value = controls.OfType<TextBox>().Single();
            Assert.IsTrue(value.IsReadOnly);
            Assert.AreEqual("fixture-key", value.Text);
            var saved = controls.OfType<CheckBox>().Single();
            var confirm = controls.OfType<Button>().Single();
            Assert.IsFalse(confirm.IsEnabled);
            window.Close();
            Assert.IsTrue(window.IsVisible, "Closing the dialog must not silently discard the only key.");
            saved.IsChecked = true;
            Assert.IsTrue(confirm.IsEnabled);
            saved.IsChecked = false;
            Assert.IsFalse(confirm.IsEnabled);
            saved.IsChecked = true;
            confirm.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        }, () => new WorkspaceRepositoryRecoveryUi().ConfirmRecoveryKey("Fixture", "fixture-key"));
    }

    [STATestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public void UnlockReturnsTrimmedRecoveryMaterialOnlyAfterConfirmation(bool confirm)
    {
        string? result = null;
        InteractWithDialog("解锁受保护工作区", window =>
        {
            var controls = ((StackPanel)window.Content).Children;
            StringAssert.Contains(controls.OfType<TextBlock>().Single().Text, "Fixture");
            controls.OfType<TextBox>().Single().Text = "  fixture-key  ";
            if (confirm) controls.OfType<Button>().Single().RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            else window.Close();
        }, () => result = new WorkspaceRepositoryRecoveryUi().PromptRecoveryKey("Fixture"));
        Assert.AreEqual(confirm ? "fixture-key" : null, result);
    }

    private static void InteractWithDialog(string title, Action<Window> interact, Action show)
    {
        var dispatcher = Dispatcher.CurrentDispatcher;
        Exception? failure = null;
        bool visited = false;
        dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, () =>
        {
            try
            {
                var dialog = PresentationSource.CurrentSources.OfType<PresentationSource>()
                    .Where(source => source.Dispatcher == dispatcher)
                    .Select(source => source.RootVisual).OfType<Window>().Single(window => window.Title == title);
                dialog.Opacity = 0;
                visited = true;
                interact(dialog);
                Assert.IsFalse(dialog.IsVisible, "The requested action should dismiss the dialog.");
            }
            catch (Exception error)
            {
                failure = error;
                Dispatcher.ExitAllFrames();
            }
        });
        show();
        if (failure is not null) ExceptionDispatchInfo.Capture(failure).Throw();
        Assert.IsTrue(visited);
    }
}
