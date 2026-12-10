using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Text.Json;

namespace VibeTable.Desktop.Services;

/// <summary>One approved service request, with one connection and a pull-only response stream.</summary>
internal sealed class PluginServiceHttpExchange
{
    internal const int ChunkBytes = 64 * 1024;
    internal const int UploadBytes = 16 * 1024 * 1024;
    internal const int DownloadBytes = 32 * 1024 * 1024;

    private readonly Uri _url;
    private readonly HttpMethod _method;
    private readonly Uri _sidecar;
    private readonly JsonElement _headers;
    private readonly string _sessionHeader;
    private readonly CancellationTokenSource _lifetime = new();
    private readonly MemoryStream _upload = new();
    private HttpClient? _client;
    private HttpRequestMessage? _message;
    private HttpResponseMessage? _response;
    private Stream? _stream;
    private int _downloaded;
    private int _connected;
    internal string Id { get; } = Guid.NewGuid().ToString("N");
    internal string OpenRequest { get; }
    internal string ServiceId { get; }
    internal long Start { get; }
    internal TimeSpan Timeout { get; }
    internal bool Expired => Stopwatch.GetElapsedTime(Start) >= Timeout;
    internal CancellationToken Lifetime => _lifetime.Token;

    // The owning surface registry serializes admission, release and deferred disposal.
    internal string? StopCode { get; set; }
    internal bool Busy { get; set; }
    internal bool CancellationFinished { get; set; }
    internal Timer? Timer { get; set; }

    internal PluginServiceHttpExchange(string openRequest, string serviceId, string origin, string url, string method,
        JsonElement headers, int timeoutMs, Uri sidecar, string sessionHeader, long started)
    {
        Start = started;
        OpenRequest = openRequest;
        ServiceId = serviceId;
        Timeout = TimeSpan.FromMilliseconds(timeoutMs);
        _sidecar = sidecar;
        _sessionHeader = sessionHeader;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var target) ||
            target.Scheme is not ("http" or "https") || HasUserInfo(target) || target.Fragment.Length != 0 ||
            !SameOrigin(new Uri(origin), target) || IsSidecar(target, sidecar))
            throw Invalid();
        _url = target;
        _method = method switch
        {
            "GET" => HttpMethod.Get, "HEAD" => HttpMethod.Head, "POST" => HttpMethod.Post,
            "PUT" => HttpMethod.Put, "PATCH" => HttpMethod.Patch, "DELETE" => HttpMethod.Delete,
            "OPTIONS" => HttpMethod.Options, _ => throw Invalid(),
        };
        ValidateHeaders(headers, sessionHeader);
        _headers = headers;
    }

    private static bool HasUserInfo(Uri uri) => uri.UserInfo.Length != 0 || uri.GetLeftPart(UriPartial.Authority).Contains('@') ||
        uri.OriginalString.Split("://", 2).Last().Split('/', '?', '#')[0].Contains('@');

    private static bool SameOrigin(Uri left, Uri right) => left.Scheme == right.Scheme &&
        left.IdnHost.Equals(right.IdnHost, StringComparison.OrdinalIgnoreCase) && left.Port == right.Port;

    internal static bool IsSidecar(Uri uri, Uri sidecar) => uri.Port == sidecar.Port &&
        (uri.IsLoopback || uri.IdnHost.Equals(sidecar.IdnHost, StringComparison.OrdinalIgnoreCase) ||
         IPAddress.TryParse(uri.IdnHost, out var address) && IsLocalAddress(address));

    private static bool IsLocalAddress(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        return IPAddress.IsLoopback(address) || address.Equals(IPAddress.Any) || address.Equals(IPAddress.IPv6Any);
    }

    private static readonly HashSet<string> Restricted = new(StringComparer.OrdinalIgnoreCase)
    {
        "Host", "Connection", "Keep-Alive", "Transfer-Encoding", "Content-Length", "Trailer", "TE",
        "Upgrade", "Expect", "Cookie", "Cookie2", "Set-Cookie", "Set-Cookie2", "Origin", "Referer",
        "Forwarded", "Via", "Proxy", "HTTP2-Settings",
    };

    private static bool Forbidden(string name) => Restricted.Contains(name) ||
        name.StartsWith("X-VibeTable-", StringComparison.OrdinalIgnoreCase) ||
        name.StartsWith("Sec-", StringComparison.OrdinalIgnoreCase) ||
        name.StartsWith("Proxy-", StringComparison.OrdinalIgnoreCase) ||
        name.StartsWith("X-Forwarded-", StringComparison.OrdinalIgnoreCase);

    private static bool IsToken(char c) => char.IsAsciiLetterOrDigit(c) || "!#$%&'*+-.^_`|~".Contains(c);
    internal static bool IsHeaderValue(string text) => text.Length <= 8192 && text.All(c => c is >= ' ' and <= '~');

    private static void ValidateHeaders(JsonElement headers, string sessionHeader)
    {
        if (headers.ValueKind == JsonValueKind.Undefined) return;
        if (headers.ValueKind != JsonValueKind.Object) throw Invalid();
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var property in headers.EnumerateObject())
        {
            string name = property.Name;
            if (!names.Add(name) || names.Count > 64 || name.Length is 0 or > 128 || !name.All(IsToken) ||
                Forbidden(name) || name.Equals(sessionHeader, StringComparison.OrdinalIgnoreCase)) throw Invalid();
            if (property.Value.ValueKind == JsonValueKind.String && IsHeaderValue(property.Value.GetString()!)) continue;
            if (property.Value.ValueKind != JsonValueKind.Object) throw Invalid();
            var fields = new HashSet<string>(StringComparer.Ordinal);
            foreach (var field in property.Value.EnumerateObject())
                if (!fields.Add(field.Name) || field.Name is not ("secretRef" or "prefix") ||
                    field.Value.ValueKind != JsonValueKind.String || !IsHeaderValue(field.Value.GetString()!)) throw Invalid();
            if (!property.Value.TryGetProperty("secretRef", out var reference) ||
                string.IsNullOrWhiteSpace(reference.GetString())) throw Invalid();
        }
    }

    internal void Write(JsonElement data)
    {
        if (_message is not null || data.ValueKind != JsonValueKind.String) throw Invalid();
        if (data.GetString()!.Length > ((ChunkBytes + 2) / 3) * 4) throw TooLarge();
        if (!data.TryGetBytesFromBase64(out var bytes)) throw Invalid();
        if (bytes.Length > ChunkBytes || _upload.Length + bytes.Length > UploadBytes) throw TooLarge();
        _upload.Write(bytes);
    }

    internal async Task<object> SendAsync(Func<string, string> secret, Action<Action> useCurrent, CancellationToken token)
    {
        if (_message is not null) throw Invalid();
        _message = new(_method, _url) { Version = HttpVersion.Version11, VersionPolicy = HttpVersionPolicy.RequestVersionExact };
        if (_upload.Length > 0)
            _message.Content = new ByteArrayContent(_upload.GetBuffer(), 0, checked((int)_upload.Length));
        if (_headers.ValueKind == JsonValueKind.Object)
            foreach (var h in _headers.EnumerateObject())
            {
                string value = h.Value.ValueKind == JsonValueKind.String ? h.Value.GetString()! :
                    (h.Value.TryGetProperty("prefix", out var prefix) ? prefix.GetString() : "") +
                    secret(h.Value.GetProperty("secretRef").GetString()!);
                if (!IsHeaderValue(value)) throw Invalid();
                if (!_message.Headers.TryAddWithoutValidation(h.Name, value))
                {
                    _message.Content ??= new ByteArrayContent([]);
                    if (!_message.Content.Headers.TryAddWithoutValidation(h.Name, value)) throw Invalid();
                }
            }
        var handler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false, UseProxy = false, UseCookies = false, Credentials = null,
            AutomaticDecompression = DecompressionMethods.None, ActivityHeadersPropagator = null,
            MaxResponseHeadersLength = 32, MaxResponseDrainSize = 0, ConnectCallback = ConnectOnceAsync,
        };
        _client = new HttpClient(handler) { Timeout = System.Threading.Timeout.InfiniteTimeSpan };
        Task<HttpResponseMessage>? sending = null;
        useCurrent(() => sending = _client.SendAsync(_message, HttpCompletionOption.ResponseHeadersRead, token));
        _response = await sending!.ConfigureAwait(false);
        if (_method != HttpMethod.Head && _response.Content.Headers.ContentLength is > DownloadBytes) throw TooLarge();
        _stream = await _response.Content.ReadAsStreamAsync(token).ConfigureAwait(false);
        var blocked = _response.Headers.Connection.ToHashSet(StringComparer.OrdinalIgnoreCase);
        blocked.Add("Authorization");
        blocked.Add(_sessionHeader);
        if (_headers.ValueKind == JsonValueKind.Object)
            foreach (var supplied in _headers.EnumerateObject())
                if (supplied.Value.ValueKind == JsonValueKind.Object) blocked.Add(supplied.Name);
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var h in _response.Headers.Concat(_response.Content.Headers))
            if ((!Forbidden(h.Key) || h.Key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) && !blocked.Contains(h.Key))
                headers[h.Key] = string.Join(", ", h.Value);
        return new { status = (int)_response.StatusCode, headers };
    }

    private async ValueTask<Stream> ConnectOnceAsync(SocketsHttpConnectionContext context, CancellationToken token)
    {
        // One handler belongs to one message. Even a transport retry cannot create a second connection.
        if (Interlocked.Exchange(ref _connected, 1) != 0) throw new IOException();
        var target = context.DnsEndPoint;
        var addresses = await Dns.GetHostAddressesAsync(target.Host, token).ConfigureAwait(false);
        if (target.Port == _sidecar.Port && addresses.Any(IsLocalAddress)) throw Invalid();
        var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
        try
        {
            await socket.ConnectAsync(addresses, target.Port, token).ConfigureAwait(false);
            return new NetworkStream(socket, ownsSocket: true);
        }
        catch { socket.Dispose(); throw; }
    }

    internal async Task<(byte[] Data, bool Done)> ReadAsync(CancellationToken token)
    {
        if (_stream is null) throw Invalid();
        // At the boundary, one byte distinguishes an exactly full body from an oversized stream.
        byte[] data = new byte[Math.Min(ChunkBytes, DownloadBytes - _downloaded + 1)];
        int size = await _stream.ReadAsync(data, token).ConfigureAwait(false);
        _downloaded += size;
        if (_downloaded > DownloadBytes) throw TooLarge();
        return (size == data.Length ? data : data[..size], size == 0);
    }

    internal Task CancelAsync() => _lifetime.CancelAsync();
    internal void Dispose()
    {
        Timer?.Dispose();
        _response?.Dispose();
        _message?.Dispose();
        _client?.Dispose();
        _upload.Dispose();
        _lifetime.Dispose();
    }

    private static PluginSurfacePolicyException Invalid() => new("plugin_capability_invalid", "服务请求参数无效。");
    private static PluginSurfacePolicyException TooLarge() => new("plugin_message_too_large", "服务请求超出大小限制。");
}
