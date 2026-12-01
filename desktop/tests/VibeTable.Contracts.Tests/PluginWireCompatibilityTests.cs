using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VibeTable.Contracts.Tests;

[TestClass]
public sealed class PluginWireCompatibilityTests
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    // A host receives these payloads from the worker and projects them back to
    // the renderer. Inbound-only tests cannot detect fields lost on that hop.
    [TestMethod]
    [DataRow("manifest", typeof(PluginRuntimeManifest))]
    [DataRow("result", typeof(PluginRuntimeResult))]
    [DataRow("interaction", typeof(PluginRuntimeInteractionSnapshot))]
    [DataRow("error", typeof(PluginRuntimeSafeError))]
    [DataRow("event", typeof(PluginEventEnvelope))]
    public void ForwardedPluginPayloadPreservesThePublishedWireShape(string key, Type type)
    {
        string path = Path.Combine(AppContext.BaseDirectory, "fixtures", "plugin-platform-v1.json");
        JsonNode expected = JsonNode.Parse(File.ReadAllText(path))![key]!;
        object? received = expected.Deserialize(type, Options);
        Assert.IsNotNull(received);

        JsonNode? forwarded = JsonSerializer.SerializeToNode(received, type, Options);
        Assert.IsTrue(JsonNode.DeepEquals(expected, forwarded), $"Forwarded {key}: {forwarded}");
    }

    [TestMethod]
    public void LegacyTaskWithoutInstallationIdentityRemainsUnboundWhenForwarded()
    {
        string path = Path.Combine(AppContext.BaseDirectory, "fixtures", "plugin-platform-v1.json");
        JsonNode legacy = JsonNode.Parse(File.ReadAllText(path))!["task"]!;
        var snapshot = legacy.Deserialize<PluginRuntimeTaskSnapshot>(Options);
        Assert.IsNotNull(snapshot);

        JsonNode forwarded = JsonSerializer.SerializeToNode(snapshot, Options)!;
        foreach (string name in new[] { "installationId", "installationRevision", "surfaceToken" })
        {
            Assert.IsNull(forwarded[name], $"A legacy task must not acquire a {name}.");
            forwarded.AsObject().Remove(name);
        }
        Assert.IsNull(forwarded["progress"], "Completed legacy tasks have no active progress.");
        forwarded.AsObject().Remove("progress");
        Assert.IsTrue(JsonNode.DeepEquals(legacy, forwarded), forwarded.ToJsonString());
    }
}
