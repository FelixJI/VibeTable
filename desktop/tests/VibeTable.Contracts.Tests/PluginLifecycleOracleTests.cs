using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VibeTable.Contracts.Tests;

[TestClass]
public sealed class PluginLifecycleOracleTests
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    [TestMethod]
    public void HostReadsCatalogTransitionsAndTheirAuditEventsFromTheReferenceProvider()
    {
        JsonArray cases = ReferenceOracle.Load("plugin-catalog-python-oracle.json")["cases"]!.AsArray();
        JsonNode installed = ReferenceOracle.Case(cases, "install-snapshot")["result"]!;
        JsonNode lifecycle = ReferenceOracle.Case(cases, "set-enabled-lifecycle");
        JsonNode audits = ReferenceOracle.Case(cases, "list-audit")["reader"]!;

        var stages = new[] { installed, lifecycle["enabled"]!, lifecycle["disabled"]! };
        var eventTypes = new[] { "install", "enable", "disable" };
        foreach (var (wire, index) in stages.Select((stage, index) => (stage, index)))
        {
            var snapshot = wire.Deserialize<PluginRuntimeSnapshot>(Options)!;
            Assert.AreEqual(index + 1, snapshot.Revision);
            Assert.AreEqual((string?)wire["status"], snapshot.Status);
            Assert.IsNull(snapshot.InstallationId);
            JsonNode forwarded = JsonSerializer.SerializeToNode(snapshot, Options)!;
            // Older catalog snapshots include a provider-local development path.
            // The installed identity and public manifest still travel to the UI.
            foreach (string field in new[] { "projectKey", "pluginId", "version", "packageHash", "sourceType", "sourceLocation", "sourceChanged", "manifest", "schemas", "status", "disabledReason", "blockingReasons", "revision" })
                Assert.IsTrue(JsonNode.DeepEquals(wire[field], forwarded[field]), field);

            JsonNode auditWire = audits[index]!;
            var entry = auditWire.Deserialize<PluginRuntimeAuditEvent>(Options)!;
            Assert.AreEqual(snapshot.PluginId, entry.PluginId);
            Assert.AreEqual(snapshot.PackageHash, entry.PackageHash);
            Assert.AreEqual(eventTypes[index], entry.EventType);
            Assert.AreEqual("succeeded", entry.Outcome);
            var auditProjection = JsonSerializer.SerializeToNode(entry, Options)!.AsObject();
            foreach (string stamp in new[] { "startedAt", "finishedAt" })
            {
                Assert.AreEqual(auditWire[stamp]!.GetValue<DateTimeOffset>(), auditProjection[stamp]!.Deserialize<DateTimeOffset>());
                auditProjection[stamp] = auditWire[stamp]!.DeepClone();
            }
            Assert.IsTrue(JsonNode.DeepEquals(auditWire, auditProjection));
        }
    }

    [TestMethod]
    public void NativeInstallPlanCarriesRevisionBindingAndLegacyPlanRemainsUnbound()
    {
        foreach (JsonNode? example in ReferenceOracle.Load("fixtures/plugin-install-host-plans.json").AsArray())
        {
            JsonNode wire = example!["params"]!["plan"]!;
            var plan = wire.Deserialize<PluginRuntimeInstallPlan>(Options)!;
            bool native = (string?)example["name"] == "native";
            Assert.AreEqual(native ? "installation-native" : null, plan.TargetInstallationId);
            Assert.AreEqual(native ? 7 : (int?)null, plan.TargetRevision);
            JsonNode forwarded = JsonSerializer.SerializeToNode(plan, Options)!;
            foreach (string field in new[] { "targetInstallationId", "targetRevision", "planId", "projectKey", "projectRevision", "sourceLocation", "sourceType", "packageHash", "schemas", "blockingReasons" })
                Assert.IsTrue(JsonNode.DeepEquals(wire[field], forwarded[field]), field);
            Assert.AreEqual(wire["manifest"]!["actions"]!.AsArray().Count, plan.Manifest.Actions.Count);
        }
        JsonNode decision = ReferenceOracle.Load("fixtures/plugin-lifecycle-host-executions.json");
        var change = decision.Deserialize<PluginSetEnabledParams>(Options)!;
        Assert.IsFalse(change.Enabled);
        Assert.AreEqual(7, change.ExpectedRevision);
        Assert.IsTrue(JsonNode.DeepEquals(decision, JsonSerializer.SerializeToNode(change, Options)));
    }
}

internal static class ReferenceOracle
{
    internal static JsonNode Load(string relative)
    {
        for (var root = new DirectoryInfo(AppContext.BaseDirectory); root is not null; root = root.Parent)
        {
            string path = Path.Combine(root.FullName, "contracts", "v2", relative);
            if (File.Exists(path)) return JsonNode.Parse(File.ReadAllText(path))!;
        }
        throw new FileNotFoundException(relative);
    }

    internal static JsonNode Case(JsonArray cases, string name) =>
        cases.Single(item => (string?)item!["name"] == name)!;
}
