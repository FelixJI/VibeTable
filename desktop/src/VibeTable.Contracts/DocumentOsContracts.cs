using System.Text.Json.Serialization;

namespace VibeTable.Contracts;

/// <summary>
/// Renderer-safe error for native document actions. No local path or provider
/// detail crosses the WebView boundary.
/// </summary>
public sealed record DocumentOperationFailedPayload(
    [property: JsonPropertyName("message")] string Message,
    [property: JsonPropertyName("code")] string? Code = null,
    [property: JsonPropertyName("originId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? OriginId = null);

public sealed record DocumentWorkspaceChangedPayload(
    [property: JsonPropertyName("reason")] string Reason,
    [property: JsonPropertyName("affectedCount")] int AffectedCount,
    [property: JsonPropertyName("originId"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    string? OriginId = null);
