using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace VibeTable.Desktop.Services;

internal sealed record PluginServiceBinding(string ServiceId, string Origin);

/// <summary>Host-owned approval and credential storage under the launch-selected product data root.</summary>
internal sealed class PluginServiceVault(
    string productDataRoot, Func<PluginSurfaceSession, string, string, CancellationToken, Task<bool>> confirm)
{
    private readonly string _directory = Path.Combine(Path.GetFullPath(productDataRoot), "plugin-services");
    // The shell already holds the data-root session lock across processes. Serialize file
    // transactions across windows and keep native confirmation outside the file lock.
    private static readonly Lock Storage = new();
    private static readonly SemaphoreSlim Approval = new(1, 1);

    private sealed record Owner(Guid Workspace, string Plugin, string Installation);
    private sealed record Credential(string Reference, string Value);
    private sealed record Service(Owner Owner, string Name, PluginServiceBinding Binding,
        Dictionary<string, Credential> Credentials);

    internal async Task<PluginServiceBinding> ConfigureAsync(PluginSurfaceSession surface, string name,
        string origin, Func<CancellationToken, Task> authorize, Action<Action> useCurrent, CancellationToken token)
    {
        Owner owner = GetOwner(surface);
        ValidateName(name);
        string canonical = CanonicalOrigin(origin);
        await Approval.WaitAsync(token);
        try
        {
            var existing = Transaction(owner, services => Existing(services, owner, name, canonical));
            if (existing is not null) return existing;
            if (!await confirm(surface, name, canonical, token)) throw Error("plugin_cancel_requested");
            await authorize(token);
            var binding = new PluginServiceBinding(Guid.NewGuid().ToString("N"), canonical);
            useCurrent(() => Transaction(owner, services =>
            {
                token.ThrowIfCancellationRequested();
                services.Add(new(owner, name, binding, []));
                Save(owner, services);
                return true;
            }));
            return binding;
        }
        finally { Approval.Release(); }
    }

    private static PluginServiceBinding? Existing(List<Service> services, Owner owner, string name, string origin)
    {
        var existing = services.Find(service => service.Owner == owner && service.Name == name);
        if (existing is null) return null;
        // A different origin requires a new service name and a new approval. Old references
        // stay with the original service even after the plugin selects a different service.
        return existing.Binding.Origin == origin ? existing.Binding : throw Error();
    }

    internal string SetSecret(PluginSurfaceSession surface, string serviceId, string name, string value,
        Action<Action> useCurrent)
    {
        Owner owner = GetOwner(surface);
        ValidateName(name);
        if (string.IsNullOrEmpty(value) || value.Any(char.IsControl) || Encoding.UTF8.GetByteCount(value) > 8192)
            throw Error();
        string reference = Guid.NewGuid().ToString("N");
        useCurrent(() => Transaction(owner, services =>
        {
            var credentials = FindService(services, owner, serviceId).Credentials;
            if (credentials.TryGetValue(name, out var previous)) reference = previous.Reference;
            credentials[name] = new(reference, value);
            Save(owner, services);
            return true;
        }));
        return reference;
    }

    internal void DeleteSecret(PluginSurfaceSession surface, string serviceId, string secretRef, Action<Action> useCurrent)
    {
        Owner owner = GetOwner(surface);
        useCurrent(() => Transaction(owner, services =>
        {
            var credentials = FindService(services, owner, serviceId).Credentials;
            var entry = FindCredential(credentials, secretRef);
            credentials.Remove(entry.Key);
            Save(owner, services);
            return true;
        }));
    }

    internal string ResolveOrigin(PluginSurfaceSession surface, string serviceId)
    {
        Owner owner = GetOwner(surface);
        return Transaction(owner, services => FindService(services, owner, serviceId).Binding.Origin);
    }

    internal string ResolveSecret(PluginSurfaceSession surface, string serviceId, string secretRef)
    {
        Owner owner = GetOwner(surface);
        return Transaction(owner, services =>
            FindCredential(FindService(services, owner, serviceId).Credentials, secretRef).Value.Value);
    }

    private static Service FindService(List<Service> services, Owner owner, string serviceId) =>
        services.Find(service => service.Owner == owner && service.Binding.ServiceId == serviceId) ?? throw Error();

    private static KeyValuePair<string, Credential> FindCredential(Dictionary<string, Credential> credentials, string reference)
    {
        foreach (var entry in credentials)
            if (entry.Value.Reference == reference) return entry;
        throw Error();
    }

    private static Owner GetOwner(PluginSurfaceSession surface)
    {
        if (surface.Context is not { } context || context.ProjectKey != surface.ProjectKey
            || !context.ProjectKey.StartsWith("local:", StringComparison.Ordinal)
            || !Guid.TryParseExact(context.ProjectKey.AsSpan(6), "N", out var workspace) || workspace == Guid.Empty
            || string.IsNullOrWhiteSpace(surface.InstallationId) || string.IsNullOrWhiteSpace(surface.PluginId))
            throw Error("plugin_session_stale");
        return new(workspace, surface.PluginId, surface.InstallationId);
    }

    internal static string CanonicalOrigin(string origin)
    {
        if (string.IsNullOrWhiteSpace(origin) || origin.Length > 2048
            || origin.Any(c => char.IsControl(c) || char.IsWhiteSpace(c))
            || origin.IndexOfAny(['@', '?', '#', '\\', '%']) >= 0
            || !Uri.TryCreate(origin, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")
            || uri.HostNameType is not (UriHostNameType.Dns or UriHostNameType.IPv4 or UriHostNameType.IPv6)
            || !origin.StartsWith(uri.Scheme + "://", StringComparison.OrdinalIgnoreCase))
            throw Error();
        var authority = origin.AsSpan(uri.Scheme.Length + 3);
        int slash = authority.IndexOf('/');
        if (authority.IsEmpty || (slash >= 0 && slash != authority.Length - 1)) throw Error();
        // Use the ASCII IDN spelling in the native prompt and in origin comparisons.
        string host = uri.HostNameType == UriHostNameType.IPv6 ? "[" + uri.IdnHost + "]" : uri.IdnHost;
        return uri.Scheme + "://" + host + (uri.IsDefaultPort ? "" : ":" + uri.Port.ToString(CultureInfo.InvariantCulture));
    }

    private static void ValidateName(string name)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Length > 128 || name != name.Trim()
            || name.EnumerateRunes().Any(r => Rune.GetUnicodeCategory(r) is UnicodeCategory.Control
                or UnicodeCategory.Format or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator))
            throw Error();
    }

    private T Transaction<T>(Owner owner, Func<List<Service>, T> operation)
    {
        lock (Storage)
        {
            try { return operation(Read(owner)); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or CryptographicException or JsonException)
            {
                throw Error("plugin_request_failed");
            }
        }
    }

    private string VaultPath(Owner owner) => Path.Combine(_directory, owner.Workspace.ToString("N") + ".dpapi");

    private List<Service> Read(Owner owner)
    {
        byte[] ciphertext;
        try { ciphertext = File.ReadAllBytes(VaultPath(owner)); }
        catch (FileNotFoundException) { return []; }
        catch (DirectoryNotFoundException) { return []; }
        byte[] plaintext = ProtectedData.Unprotect(ciphertext, owner.Workspace.ToByteArray(), DataProtectionScope.CurrentUser);
        try { return JsonSerializer.Deserialize<List<Service>>(plaintext) ?? throw new JsonException(); }
        finally { CryptographicOperations.ZeroMemory(plaintext); }
    }

    private void Save(Owner owner, List<Service> services)
    {
        byte[] plaintext = JsonSerializer.SerializeToUtf8Bytes(services);
        byte[] ciphertext;
        try { ciphertext = ProtectedData.Protect(plaintext, owner.Workspace.ToByteArray(), DataProtectionScope.CurrentUser); }
        finally { CryptographicOperations.ZeroMemory(plaintext); }
        Directory.CreateDirectory(_directory);
        string path = VaultPath(owner);
        string staging = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var stream = new FileStream(staging, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(ciphertext);
                stream.Flush(flushToDisk: true);
            }
            File.Move(staging, path, overwrite: true);
        }
        finally { File.Delete(staging); }
    }

    private static PluginSurfacePolicyException Error(string code = "plugin_capability_invalid") =>
        new(code, "插件服务请求未完成。");
}
