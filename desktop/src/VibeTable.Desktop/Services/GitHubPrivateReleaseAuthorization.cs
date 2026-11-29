using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Linq;
using System.Text.RegularExpressions;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace VibeTable.Desktop.Services;

/// <summary>
/// One session-scoped grant: the user's own fine-grained PAT bound to exactly one
/// GitHub repository. The token lives only in this process' memory and is never
/// rendered by <see cref="ToString"/> (records print their public members).
/// </summary>
internal sealed record GitHubPrivateReleaseGrant(string Owner, string Name)
{
    internal string Token { get; init; } = "";

    /// <summary>
    /// Session lifetime of this grant. Revoking, replacing (re-authorizing) or
    /// clearing the authorization cancels it, and the private download path
    /// links it into its own token so the in-flight download that holds this
    /// grant stops instead of continuing with a retired token.
    /// </summary>
    internal CancellationToken Lifetime { get; init; }

    public string Slug => Owner + "/" + Name;

    public override string ToString() => Slug;
}

/// <summary>
/// In-memory, session-only store of private repository grants. Nothing here is
/// persisted, traced or exposed to the WebView; the host drops it on exit.
/// Every grant owns a lifetime: removing it cancels that lifetime *outside* the
/// store lock, so a download being cancelled never runs under the lock.
/// </summary>
internal sealed class GitHubPrivateReleaseAuthorizations
{
    private sealed record Entry(GitHubPrivateReleaseGrant Grant, CancellationTokenSource Lifetime);

    private readonly object _gate = new();
    // GitHub repository slugs are case-insensitive; the grant still names one
    // repository and is only ever sent to api.github.com for that repository.
    private readonly Dictionary<string, Entry> _grants =
        new(StringComparer.OrdinalIgnoreCase);

    public int Count
    {
        get { lock (_gate) return _grants.Count; }
    }

    public IReadOnlyList<string> Slugs
    {
        get
        {
            lock (_gate)
            {
                return _grants.Values
                    .Select(entry => entry.Grant.Slug)
                    .OrderBy(slug => slug, StringComparer.OrdinalIgnoreCase)
                    .ToArray();
            }
        }
    }

    public GitHubPrivateReleaseGrant? Find(string owner, string name)
    {
        lock (_gate)
        {
            return _grants.TryGetValue(Key(owner, name), out Entry? entry)
                ? entry.Grant
                : null;
        }
    }

    /// <summary>Grants or replaces the authorization for exactly one repository.
    /// A replaced grant gets a fresh lifetime; the previous lifetime is cancelled
    /// once the lock has been released.</summary>
    internal void Grant(string owner, string name, string token)
    {
        var lifetime = new CancellationTokenSource();
        var entry = new Entry(
            new GitHubPrivateReleaseGrant(owner, name) { Token = token, Lifetime = lifetime.Token },
            lifetime);
        Entry? previous;
        lock (_gate)
        {
            _grants.TryGetValue(Key(owner, name), out previous);
            _grants[Key(owner, name)] = entry;
        }
        Cancel(previous);
    }

    internal bool Revoke(string owner, string name)
    {
        Entry? removed;
        bool found;
        lock (_gate)
        {
            found = _grants.Remove(Key(owner, name), out removed);
        }
        Cancel(removed);
        return found;
    }

    public void Clear()
    {
        List<Entry> removed;
        lock (_gate)
        {
            removed = _grants.Values.ToList();
            _grants.Clear();
        }
        foreach (Entry entry in removed)
        {
            Cancel(entry);
        }
    }

    // The lifetime source is cancelled but deliberately never disposed: a
    // download that already captured the grant may still be linking or
    // registering on it, and Register on a disposed source throws instead of
    // running the callback immediately. A cancelled source is collected with
    // the grant. Callback exceptions are not the store's business either: the
    // cancelled state is set before any callback runs.
    private static void Cancel(Entry? entry)
    {
        if (entry is null) return;
        try
        {
            entry.Lifetime.Cancel();
        }
        catch (AggregateException)
        {
        }
    }

    private static string Key(string owner, string name) => owner.Trim() + "/" + name.Trim();
}

/// <summary>Accepts only a bare token: printable ASCII without whitespace.</summary>
internal static class GitHubPrivateReleaseToken
{
    internal const int MinLength = 8;
    internal const int MaxLength = 255;

    private static readonly Regex PrintableAscii = new(@"^[\x21-\x7E]+$", RegexOptions.CultureInvariant);

    public static bool TryNormalize(string? input, out string token, out string error)
    {
        token = "";
        error = "";
        string value = (input ?? "").Trim();
        const string bearer = "Bearer ";
        if (value.StartsWith(bearer, StringComparison.OrdinalIgnoreCase))
        {
            value = value[bearer.Length..].Trim();
        }
        if (value.Length == 0)
        {
            error = "请输入 GitHub 细粒度访问令牌。";
            return false;
        }
        if (value.Length < MinLength
            || value.Length > MaxLength
            || !PrintableAscii.IsMatch(value))
        {
            error = $"令牌必须是 {MinLength}–{MaxLength} 个不含空白的可见 ASCII 字符；请只粘贴令牌本身。";
            return false;
        }
        token = value;
        return true;
    }
}

internal sealed record GitHubPrivateReleaseAuthorizationResult(bool Succeeded, string Message);

/// <summary>
/// The non-UI half of the native authorization dialog: parses the repository,
/// validates the token and updates the session store. Messages never contain
/// the token, so the dialog and the trace can show them verbatim.
/// </summary>
internal sealed class GitHubPrivateReleaseAuthorizationController
{
    private readonly GitHubPrivateReleaseAuthorizations _authorizations;
    private readonly Action<string>? _trace;

    public GitHubPrivateReleaseAuthorizationController(
        GitHubPrivateReleaseAuthorizations authorizations,
        Action<string>? trace = null)
    {
        _authorizations = authorizations ?? throw new ArgumentNullException(nameof(authorizations));
        _trace = trace;
    }

    public IReadOnlyList<string> AuthorizedRepositories => _authorizations.Slugs;

    public GitHubPrivateReleaseAuthorizationResult Authorize(string? repository, string? token)
    {
        if (TryParseGitHubRepository(repository, out RemotePluginReleaseReference? reference, out string error)
            && GitHubPrivateReleaseToken.TryNormalize(token, out string normalized, out error))
        {
            _authorizations.Grant(reference.Owner, reference.Name, normalized);
            _trace?.Invoke($"GitHub private release authorization granted; repository={reference.Slug}");
            return new GitHubPrivateReleaseAuthorizationResult(
                true,
                $"已授权 {reference.Slug}，仅本次会话有效（替换旧授权会取消正在进行的该仓库下载）。"
                + $"现在可在插件中心输入 {reference.Slug}、https://github.com/{reference.Slug} 或其 Release 地址来安装和更新。");
        }
        return new GitHubPrivateReleaseAuthorizationResult(false, error);
    }

    public GitHubPrivateReleaseAuthorizationResult Revoke(string? repository)
    {
        if (!TryParseGitHubRepository(repository, out RemotePluginReleaseReference? reference, out string error))
        {
            return new GitHubPrivateReleaseAuthorizationResult(false, error);
        }
        if (!_authorizations.Revoke(reference.Owner, reference.Name))
        {
            return new GitHubPrivateReleaseAuthorizationResult(false, $"{reference.Slug} 尚未授权。");
        }
        _trace?.Invoke($"GitHub private release authorization revoked; repository={reference.Slug}");
        return new GitHubPrivateReleaseAuthorizationResult(true, $"已清除 {reference.Slug} 的授权，正在进行的该仓库下载已取消。");
    }

    public GitHubPrivateReleaseAuthorizationResult Clear()
    {
        int count = _authorizations.Count;
        _authorizations.Clear();
        if (count > 0)
        {
            _trace?.Invoke($"GitHub private release authorizations cleared; count={count}");
        }
        return new GitHubPrivateReleaseAuthorizationResult(
            true,
            count == 0 ? "当前没有已授权的私有仓库。" : $"已清除 {count} 个仓库的授权，正在进行的私有仓库下载已取消。");
    }

    private static bool TryParseGitHubRepository(
        string? repository,
        [NotNullWhen(true)] out RemotePluginReleaseReference? reference,
        out string error)
    {
        reference = null;
        error = "";
        RemotePluginReleaseReference parsed;
        try
        {
            parsed = RemotePluginReleaseReference.Parse(repository);
        }
        catch (GitHubPluginSourceException)
        {
            error = "仓库必须是 GitHub 的 owner/repo 或 https://github.com/owner/repo 地址。";
            return false;
        }
        if (parsed.Host != PluginReleaseHost.GitHub)
        {
            error = "只支持 GitHub 仓库；Codeberg 目前仅支持公开 Release。";
            return false;
        }
        if (parsed.Mirror is not null)
        {
            error = "请粘贴 GitHub 官方地址（https://github.com/...），不要带镜像前缀；私有仓库不经过任何镜像。";
            return false;
        }
        reference = parsed;
        return true;
    }
}

/// <summary>
/// Native WPF dialog (no bridge message, no WebView access): a PasswordBox takes
/// the token and the window only ever shows repository slugs and result
/// messages. The token is handed to the session store and cleared from the
/// control immediately.
/// </summary>
internal sealed class GitHubPrivateReleaseAuthorizationWindow : Window
{
    private const string HelpText =
        "插件中心可以直接安装和更新 GitHub 私有仓库的正式 Release。请使用你自己的细粒度访问令牌"
        + "（Repository permissions → Contents: Read-only），并只授予需要安装的那个仓库。\n\n"
        + "令牌只保存在本次宿主进程的内存中：不会写入磁盘、偏好设置或日志，网页、插件和 WebView 看不到它。"
        + "它只会作为 Bearer 发送到 api.github.com 的该仓库 Release 元数据与资产 API；"
        + "私有资产直连官方 API 与其签名 CDN，不经过任何镜像或下载代理。退出 VibeTable 后授权即失效。\n\n"
        + "已授权的仓库始终走官方通道，直到在这里撤销（即使它后来变成了公开仓库）；撤销、替换或清除会取消正在进行的该仓库下载。"
        + "仓库转为公开后想改用镜像，先撤销它的授权即可。";

    private readonly GitHubPrivateReleaseAuthorizationController _controller;
    private readonly TextBox _repositoryBox;
    private readonly PasswordBox _tokenBox;
    private readonly TextBlock _statusText;
    private readonly TextBlock _authorizedText;

    public GitHubPrivateReleaseAuthorizationWindow(
        GitHubPrivateReleaseAuthorizations authorizations,
        Action<string>? trace = null)
    {
        _controller = new GitHubPrivateReleaseAuthorizationController(authorizations, trace);
        Title = "授权 GitHub 私有插件仓库";
        Width = 640;
        Height = 560;
        MinWidth = 520;
        MinHeight = 460;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        ShowInTaskbar = false;
        SetResourceReference(BackgroundProperty, "VtWindowBackgroundBrush");
        SetResourceReference(ForegroundProperty, "VtWindowTextBrush");

        var root = new Grid { Margin = new Thickness(20) };
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        Content = root;

        root.Children.Add(new TextBlock
        {
            Text = HelpText,
            TextWrapping = TextWrapping.Wrap,
            LineHeight = 20,
            FontSize = 12.5,
            Opacity = 0.9,
        });

        var form = new Grid { Margin = new Thickness(0, 18, 0, 0) };
        form.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        form.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        form.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        form.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        Grid.SetRow(form, 1);
        root.Children.Add(form);

        form.Children.Add(FieldLabel("仓库", 0));
        _repositoryBox = new TextBox
        {
            Margin = new Thickness(12, 0, 0, 12),
            Padding = new Thickness(6, 4, 6, 4),
            ToolTip = "owner/repo，或 https://github.com/owner/repo（也可粘贴该仓库的 Release 地址）",
        };
        AutomationProperties.SetAutomationId(_repositoryBox, "github-private-repository");
        Grid.SetColumn(_repositoryBox, 1);
        Grid.SetRow(_repositoryBox, 0);
        form.Children.Add(_repositoryBox);

        form.Children.Add(FieldLabel("细粒度令牌", 1));
        _tokenBox = new PasswordBox
        {
            Margin = new Thickness(12, 0, 0, 0),
            Padding = new Thickness(6, 4, 6, 4),
            ToolTip = "GitHub → Settings → Developer settings → Fine-grained tokens（Contents: Read-only）",
        };
        AutomationProperties.SetAutomationId(_tokenBox, "github-private-token");
        Grid.SetColumn(_tokenBox, 1);
        Grid.SetRow(_tokenBox, 1);
        form.Children.Add(_tokenBox);

        var buttons = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            HorizontalAlignment = HorizontalAlignment.Right,
            Margin = new Thickness(0, 18, 0, 0),
        };
        Grid.SetRow(buttons, 2);
        root.Children.Add(buttons);
        buttons.Children.Add(ActionButton("授权", OnAuthorize, isDefault: true, automationId: "github-private-authorize"));
        buttons.Children.Add(ActionButton("清除该仓库", OnRevoke, automationId: "github-private-revoke"));
        buttons.Children.Add(ActionButton("清除全部", OnClear, automationId: "github-private-clear"));
        buttons.Children.Add(ActionButton("关闭", (_, _) => Close(), isCancel: true, automationId: "github-private-close"));

        _statusText = new TextBlock
        {
            Margin = new Thickness(0, 16, 0, 0),
            TextWrapping = TextWrapping.Wrap,
            FontSize = 12.5,
        };
        AutomationProperties.SetAutomationId(_statusText, "github-private-status");
        Grid.SetRow(_statusText, 3);
        root.Children.Add(_statusText);

        var authorized = new DockPanel { Margin = new Thickness(0, 16, 0, 0) };
        Grid.SetRow(authorized, 4);
        root.Children.Add(authorized);
        TextBlock authorizedHeader = new()
        {
            Text = "本次会话已授权的仓库：",
            FontWeight = FontWeights.SemiBold,
        };
        DockPanel.SetDock(authorizedHeader, Dock.Top);
        authorized.Children.Add(authorizedHeader);
        _authorizedText = new TextBlock
        {
            TextWrapping = TextWrapping.Wrap,
            FontSize = 12.5,
            Opacity = 0.9,
        };
        AutomationProperties.SetAutomationId(_authorizedText, "github-private-authorized");
        authorized.Children.Add(_authorizedText);

        _statusText.Text = "尚未授权任何私有仓库。";
        RefreshAuthorized();
        Loaded += (_, _) => _repositoryBox.Focus();
    }

    private static TextBlock FieldLabel(string text, int row)
    {
        var label = new TextBlock
        {
            Text = text,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, 0, row == 0 ? 12 : 0),
        };
        Grid.SetRow(label, row);
        return label;
    }

    private static System.Windows.Controls.Button ActionButton(
        string text,
        RoutedEventHandler onClick,
        bool isDefault = false,
        bool isCancel = false,
        string automationId = "")
    {
        var button = new System.Windows.Controls.Button
        {
            Content = text,
            Padding = new Thickness(14, 5, 14, 5),
            Margin = new Thickness(8, 0, 0, 0),
            MinWidth = 88,
            IsDefault = isDefault,
            IsCancel = isCancel,
        };
        if (automationId.Length > 0)
        {
            AutomationProperties.SetAutomationId(button, automationId);
        }
        button.Click += onClick;
        return button;
    }

    private void OnAuthorize(object sender, RoutedEventArgs e)
    {
        GitHubPrivateReleaseAuthorizationResult result =
            _controller.Authorize(_repositoryBox.Text, _tokenBox.Password);
        // The token never lingers in the control, whatever the outcome.
        _tokenBox.Clear();
        Show(result);
    }

    private void OnRevoke(object sender, RoutedEventArgs e) => Show(_controller.Revoke(_repositoryBox.Text));

    private void OnClear(object sender, RoutedEventArgs e) => Show(_controller.Clear());

    private void Show(GitHubPrivateReleaseAuthorizationResult result)
    {
        _statusText.Text = result.Message;
        RefreshAuthorized();
    }

    private void RefreshAuthorized()
    {
        IReadOnlyList<string> slugs = _controller.AuthorizedRepositories;
        _authorizedText.Text = slugs.Count == 0 ? "（无）" : string.Join(Environment.NewLine, slugs);
    }
}
