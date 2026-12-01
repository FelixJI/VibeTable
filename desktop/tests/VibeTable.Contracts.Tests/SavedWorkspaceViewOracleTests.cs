using System.Text.Json;
using System.Text.Json.Nodes;

namespace VibeTable.Contracts.Tests;

[TestClass]
public sealed class SavedWorkspaceViewOracleTests
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    [TestMethod]
    [DataRow("save-calendar-defaults")]
    [DataRow("save-timeline-defaults")]
    [DataRow("save-gallery-defaults")]
    public void ReopeningPersistedViewPreservesLayoutAndRevisionGuard(string name)
    {
        var cases = ReferenceOracle.Load("preset-python-oracle.json")["cases"]!.AsArray();
        JsonNode example = ReferenceOracle.Case(cases, name);
        var request = example["params"]!.Deserialize<SavePresetParams>(Options)!;
        var result = example["responses"]![0]!["result"]!;
        var entry = result.Deserialize<PresetEntry>(Options)!;

        Assert.AreEqual(request.Collection, entry.Collection);
        Assert.AreEqual(request.Name, entry.Name);
        Assert.AreEqual(request.View.Kind, entry.View.Kind);
        // Legacy presets omitted collapsedGroupKeys. The current desktop writes an explicit null for that optional field.
        Assert.IsNull(entry.View.CollapsedGroupKeys);
        result["view"]!["collapsedGroupKeys"] = null;
        Assert.IsTrue(JsonNode.DeepEquals(result, JsonSerializer.SerializeToNode(entry, Options)));
        // An editor reuses the returned revision for its next save.
        var next = request with { View = entry.View, PresetId = entry.Id, ExpectedRevision = entry.Revision };
        JsonNode forwarded = JsonSerializer.SerializeToNode(next, Options)!;
        Assert.AreEqual((string?)result["id"], (string?)forwarded["presetId"]);
        Assert.AreEqual((string?)result["revision"], (string?)forwarded["expectedRevision"]);
        Assert.IsTrue(JsonNode.DeepEquals(result["view"], forwarded["view"]));
    }

    [TestMethod]
    public void NamedVersionKeepsNullZeroAndFalseDistinctWhenComparedAfterReopen()
    {
        JsonArray cases = ReferenceOracle.Load("content-version-python-oracle.json")["cases"]!.AsArray();
        JsonNode example = ReferenceOracle.Case(cases, "compare-scalar-relation-falsy");
        var request = example["params"]!.Deserialize<VersionIdParams>(Options)!;
        JsonNode result = example["responses"]![0]!["result"]!;
        var comparison = result.Deserialize<VersionCompareResult>(Options)!;
        Assert.IsTrue(comparison.Outdated);
        Assert.AreEqual(request.VersionId, comparison.VersionId);
        Assert.IsTrue(JsonNode.DeepEquals(result, JsonSerializer.SerializeToNode(comparison, Options)));
    }

    [TestMethod]
    public void FileLibraryAcceptsThePublishedDocumentProjectionAndBindsItToTheCurrentSession()
    {
        JsonArray catalog = ReferenceOracle.Load("fixtures/rpc-catalog.json")["rpcCases"]!.AsArray();
        JsonNode golden = catalog.Single(node => (string?)node!["method"] == "fileHistory.queryDocuments")!;
        var validated = WorkspaceV2Json.DeserializeStrict<RpcGoldenCaseV2>(golden.ToJsonString());
        JsonElement success = validated.Success;
        var scope = WorkspaceV2Json.DeserializeStrict<WorkspaceWireScope>(success.GetProperty("wire").GetRawText());
        scope.EnsureCurrent(scope.WorkspaceId, scope.SessionEpoch, scope.Sequence);
        Assert.ThrowsExactly<InvalidOperationException>(() => scope.EnsureCurrent(scope.WorkspaceId, scope.SessionEpoch + 1));

        JsonElement row = success.GetProperty("result").GetProperty("documents")[0];
        var document = WorkspaceV2Json.DeserializeStrict<FileDocumentSummaryV2>(row.GetRawText());
        Assert.AreEqual("季度规划.docx", document.DisplayName);
        Assert.AreEqual((ulong)3, document.FormalVersion);
        Assert.AreEqual(FileDocumentStatus.Active, document.Status);
        JsonNode wire = JsonNode.Parse(row.GetRawText())!;
        JsonNode rebound = JsonSerializer.SerializeToNode(document, WorkspaceV2Json.StrictOptions)!;
        Assert.AreEqual(document.EffectiveRevisionCreatedAt, rebound["effectiveRevisionCreatedAt"]!.Deserialize<DateTimeOffset>());
        rebound["effectiveRevisionCreatedAt"] = wire["effectiveRevisionCreatedAt"]!.DeepClone();
        Assert.IsTrue(JsonNode.DeepEquals(wire, rebound));

        wire["relativePath"] = "../restored.docx";
        Assert.ThrowsExactly<JsonException>(() => WorkspaceV2Json.DeserializeStrict<FileDocumentSummaryV2>(wire.ToJsonString()));
    }
}
