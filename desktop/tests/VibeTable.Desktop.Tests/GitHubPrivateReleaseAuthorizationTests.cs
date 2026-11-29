using System;
using System.Collections.Generic;
using System.Linq;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class GitHubPrivateReleaseAuthorizationTests
{
    private const string Token = "github_pat_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE";
    private const string ClassicToken = "ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE";

    [TestMethod]
    [DataRow("FelixJI/repo")]
    [DataRow("felixji/repo")] // GitHub slugs are case-insensitive; the grant still names one repository
    [DataRow("https://github.com/FelixJI/repo")]
    [DataRow("https://github.com/FelixJI/repo/releases")]
    [DataRow("https://github.com/FelixJI/repo/releases/tag/v1.0.0")]
    [DataRow("https://github.com/FelixJI/repo/releases/latest")]
    [DataRow("  https://github.com/FelixJI/repo/releases/download/v1.0.0/x.vtplugin  ")]
    public void AuthorizeBindsTheTokenToExactlyOneRepository(string repository)
    {
        var authorizations = new GitHubPrivateReleaseAuthorizations();
        var controller = new GitHubPrivateReleaseAuthorizationController(authorizations);

        GitHubPrivateReleaseAuthorizationResult result = controller.Authorize(repository, Token);

        Assert.IsTrue(result.Succeeded, result.Message);
        Assert.AreEqual(1, authorizations.Count);
        string slug = authorizations.Slugs.Single();
        Assert.AreEqual("FelixJI/repo", slug, StringComparer.OrdinalIgnoreCase);
        GitHubPrivateReleaseGrant grant = authorizations.Find("FELIXJI", "REPO")!;
        Assert.IsNotNull(grant, "the grant is found regardless of the case the renderer types later");
        Assert.AreEqual(Token, grant.Token);
        Assert.AreEqual(slug, grant.ToString(), "the printable form is the slug, never the token");
        Assert.IsFalse(grant.ToString().Contains(Token, StringComparison.Ordinal));
        Assert.IsNull(authorizations.Find("FelixJI", "other"), "a different repository never inherits the grant");
        Assert.IsNull(authorizations.Find("other", "repo"));
        StringAssert.Contains(result.Message, "仅本次会话有效");
        Assert.IsFalse(result.Message.Contains(Token, StringComparison.Ordinal));
    }

    [TestMethod]
    [DataRow("Bearer " + Token)]
    [DataRow("bearer " + ClassicToken)]
    [DataRow("   " + ClassicToken + "   ")]
    public void AuthorizeStripsABearerPrefixAndSurroundingWhitespace(string token)
    {
        var authorizations = new GitHubPrivateReleaseAuthorizations();
        var controller = new GitHubPrivateReleaseAuthorizationController(authorizations);

        GitHubPrivateReleaseAuthorizationResult result = controller.Authorize("FelixJI/repo", token);

        Assert.IsTrue(result.Succeeded, result.Message);
        string expected = token.Trim();
        if (expected.StartsWith("bearer ", StringComparison.OrdinalIgnoreCase)) expected = expected["bearer ".Length..];
        Assert.AreEqual(expected, authorizations.Find("FelixJI", "repo")!.Token);
    }

    [TestMethod]
    [DataRow(null)]
    [DataRow("")]
    [DataRow("    ")]
    [DataRow("short")] // below GitHubPrivateReleaseToken.MinLength
    [DataRow("has a space inside")]
    [DataRow("tab\tseparated\ttoken")]
    [DataRow("令牌不是ASCII哦哦哦哦哦哦哦")]
    [DataRow("Bearer ")] // prefix only
    public void AuthorizeRejectsTokensThatCannotBeASecret(string? token)
    {
        var authorizations = new GitHubPrivateReleaseAuthorizations();
        var controller = new GitHubPrivateReleaseAuthorizationController(authorizations);

        GitHubPrivateReleaseAuthorizationResult result = controller.Authorize("FelixJI/repo", token);

        Assert.IsFalse(result.Succeeded);
        Assert.AreEqual(0, authorizations.Count, "a rejected token must not create a grant");
        StringAssert.Contains(result.Message, "令牌");
    }

    [TestMethod]
    public void AuthorizeEnforcesTheTokenLengthBounds()
    {
        var authorizations = new GitHubPrivateReleaseAuthorizations();
        var controller = new GitHubPrivateReleaseAuthorizationController(authorizations);

        Assert.IsFalse(controller.Authorize("FelixJI/repo", new string('a', GitHubPrivateReleaseToken.MaxLength + 1)).Succeeded,
            "256 characters are refused");
        Assert.IsTrue(controller.Authorize("FelixJI/repo", new string('b', GitHubPrivateReleaseToken.MaxLength)).Succeeded,
            "exactly 255 characters are accepted");
        Assert.IsTrue(controller.Authorize("FelixJI/repo2", new string('c', GitHubPrivateReleaseToken.MinLength)).Succeeded,
            "exactly 8 characters are accepted");
        Assert.AreEqual(2, authorizations.Count);
    }

    [TestMethod]
    [DataRow("https://ghfast.top/https://github.com/FelixJI/repo")]
    [DataRow("https://ghproxy.net/https://github.com/FelixJI/repo/releases/tag/v1.0.0")]
    [DataRow("https://gh-proxy.com/https://github.com/FelixJI/repo")]
    [DataRow("https://codeberg.org/FelixJI/repo")]
    [DataRow("https://codeberg.org/FelixJI/repo/releases/tag/v1.0.0")]
    [DataRow("owner")]
    [DataRow("")]
    [DataRow("https://example.com/FelixJI/repo")]
    public void AuthorizeRejectsNonGitHubOrMirrorRepositories(string repository)
    {
        var authorizations = new GitHubPrivateReleaseAuthorizations();
        var controller = new GitHubPrivateReleaseAuthorizationController(authorizations);

        GitHubPrivateReleaseAuthorizationResult result = controller.Authorize(repository, Token);

        Assert.IsFalse(result.Succeeded);
        Assert.AreEqual(0, authorizations.Count, "the token must not be stored for a repository it cannot be bound to");
        StringAssert.Contains(result.Message, "GitHub");
        Assert.IsFalse(result.Message.Contains(Token, StringComparison.Ordinal));
    }

    [TestMethod]
    public void RevokeAndClearOnlyTouchTheSessionStore()
    {
        var authorizations = new GitHubPrivateReleaseAuthorizations();
        var controller = new GitHubPrivateReleaseAuthorizationController(authorizations);
        Assert.IsTrue(controller.Authorize("FelixJI/repo", Token).Succeeded);
        Assert.IsTrue(controller.Authorize("felixji/other", ClassicToken).Succeeded);
        CollectionAssert.AreEqual(new[] { "felixji/other", "FelixJI/repo" }, authorizations.Slugs.ToArray());

        GitHubPrivateReleaseAuthorizationResult revoked = controller.Revoke("https://github.com/FELIXJI/REPO/releases/tag/v1.0.0");
        Assert.IsTrue(revoked.Succeeded, revoked.Message);
        CollectionAssert.AreEqual(new[] { "felixji/other" }, authorizations.Slugs.ToArray(), "only the named repository loses its grant");
        Assert.AreEqual(ClassicToken, authorizations.Find("felixji", "other")!.Token);
        Assert.IsFalse(controller.Revoke("FelixJI/repo").Succeeded, "revoking twice reports the repository was not authorized");
        Assert.IsFalse(controller.Revoke("not-a-repo").Succeeded);
        Assert.IsFalse(controller.Revoke("https://codeberg.org/FelixJI/repo").Succeeded);
        Assert.AreEqual(1, authorizations.Count);

        GitHubPrivateReleaseAuthorizationResult cleared = controller.Clear();
        Assert.IsTrue(cleared.Succeeded);
        StringAssert.Contains(cleared.Message, "1");
        Assert.AreEqual(0, authorizations.Count);
        Assert.AreEqual(0, authorizations.Slugs.Count);
        Assert.IsNull(authorizations.Find("felixji", "other"));
        StringAssert.Contains(controller.Clear().Message, "没有已授权");
    }

    [TestMethod]
    public void RevokeReplaceAndClearCancelTheLifetimeOfExactlyTheirOwnGrants()
    {
        var authorizations = new GitHubPrivateReleaseAuthorizations();
        authorizations.Grant("FelixJI", "repo", Token);
        authorizations.Grant("FelixJI", "other", ClassicToken);
        GitHubPrivateReleaseGrant original = authorizations.Find("FelixJI", "repo")!;
        GitHubPrivateReleaseGrant other = authorizations.Find("FelixJI", "other")!;
        Assert.IsFalse(original.Lifetime.IsCancellationRequested);
        Assert.IsFalse(other.Lifetime.IsCancellationRequested);

        // Replacing a grant retires only the previous lifetime of that repository.
        authorizations.Grant("felixji", "REPO", ClassicToken);
        Assert.IsTrue(original.Lifetime.IsCancellationRequested, "the download holding the replaced token is cancelled");
        Assert.IsFalse(other.Lifetime.IsCancellationRequested);
        GitHubPrivateReleaseGrant replaced = authorizations.Find("FelixJI", "repo")!;
        Assert.AreEqual(ClassicToken, replaced.Token);
        Assert.AreNotEqual(original.Lifetime, replaced.Lifetime);
        Assert.IsFalse(replaced.Lifetime.IsCancellationRequested);

        // Cancellation callbacks run outside the store lock: another thread can
        // still take the lock while the callback is running.
        bool ranOutsideLock = false;
        CancellationTokenRegistration registration = replaced.Lifetime.Register(() =>
            ranOutsideLock = Task.Run(() => authorizations.Count).Wait(TimeSpan.FromSeconds(10)));
        Assert.IsTrue(authorizations.Revoke("FELIXJI", "repo"));
        registration.Dispose();
        Assert.IsTrue(ranOutsideLock, "the callback must not run while the store lock is held");
        Assert.IsTrue(replaced.Lifetime.IsCancellationRequested);
        Assert.IsFalse(other.Lifetime.IsCancellationRequested, "another repository's grant is untouched");
        Assert.IsNull(authorizations.Find("FelixJI", "repo"));

        authorizations.Clear();
        Assert.IsTrue(other.Lifetime.IsCancellationRequested, "clearing cancels every remaining lifetime");
        Assert.AreEqual(0, authorizations.Count);
        // Nothing persisted: a fresh store starts empty.
        Assert.AreEqual(0, new GitHubPrivateReleaseAuthorizations().Count);
    }

    [TestMethod]
    public void TraceReceivesSlugsOnly()
    {
        var trace = new List<string>();
        var authorizations = new GitHubPrivateReleaseAuthorizations();
        var controller = new GitHubPrivateReleaseAuthorizationController(authorizations, trace.Add);

        controller.Authorize("FelixJI/repo", Token);
        controller.Revoke("FelixJI/repo");
        controller.Clear(); // nothing left: no trace line

        Assert.AreEqual(2, trace.Count);
        Assert.IsTrue(trace.All(line => !line.Contains(Token, StringComparison.Ordinal)), "the token never reaches the trace");
        StringAssert.Contains(trace[0], "repository=FelixJI/repo");
        StringAssert.Contains(trace[1], "repository=FelixJI/repo");
    }
}
