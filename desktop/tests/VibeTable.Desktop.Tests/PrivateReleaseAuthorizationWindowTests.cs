using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class PrivateReleaseAuthorizationWindowTests
{
    [STATestMethod]
    public void DialogClearsTypedTokenAfterBothRejectedAndAcceptedAuthorization()
    {
        var session = new GitHubPrivateReleaseAuthorizations();
        var dialog = new GitHubPrivateReleaseAuthorizationWindow(session);
        try
        {
            var controls = NamedControls(dialog);
            var repository = (TextBox)controls["github-private-repository"];
            var password = (PasswordBox)controls["github-private-token"];
            var status = (TextBlock)controls["github-private-status"];
            var repositories = (TextBlock)controls["github-private-authorized"];
            void Click(string action) => controls["github-private-" + action]
                .RaiseEvent(new RoutedEventArgs(Button.ClickEvent));

            repository.Text = "example/private";
            password.Password = "invalid";
            Click("authorize");
            Assert.AreEqual(string.Empty, password.Password);
            Assert.AreEqual(0, session.Count);

            string sample = "github_pat_" + new string('X', 50);
            password.Password = sample;
            Click("authorize");
            Assert.AreEqual(string.Empty, password.Password);
            Assert.AreEqual("example/private", repositories.Text);
            Assert.IsFalse(status.Text.Contains(sample, StringComparison.Ordinal));
            var grant = session.Find("example", "private");
            Assert.IsNotNull(grant);

            repository.Text = "example/other";
            password.Password = sample;
            Click("authorize");
            repository.Text = "example/private";
            Click("revoke");
            Assert.IsTrue(grant.Lifetime.IsCancellationRequested);
            Assert.AreEqual("example/other", repositories.Text);

            Click("clear");
            Assert.AreEqual(0, session.Count);
            Assert.IsFalse(repositories.Text.Contains("example/", StringComparison.Ordinal));
        }
        finally
        {
            dialog.Close();
            session.Clear();
        }
    }

    private static Dictionary<string, FrameworkElement> NamedControls(FrameworkElement root)
    {
        var controls = new Dictionary<string, FrameworkElement>(StringComparer.Ordinal);
        void Visit(FrameworkElement node)
        {
            string id = AutomationProperties.GetAutomationId(node);
            if (!string.IsNullOrEmpty(id)) controls.Add(id, node);
            foreach (var child in LogicalTreeHelper.GetChildren(node).OfType<FrameworkElement>())
                Visit(child);
        }
        Visit(root);
        return controls;
    }
}
