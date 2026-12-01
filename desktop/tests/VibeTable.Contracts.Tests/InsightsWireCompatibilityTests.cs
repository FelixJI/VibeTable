using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VibeTable.Contracts.Tests;

[TestClass]
public sealed class InsightsWireCompatibilityTests
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    [TestMethod]
    [DataRow("list-projection-and-order", typeof(DashboardsResult))]
    [DataRow("workspace-revision", typeof(DashboardWorkspaceResult))]
    [DataRow("draft-binding-remap", typeof(SaveDashboardDraftResult))]
    [DataRow("query-record-projection", typeof(DashboardQueryResult))]
    [DataRow("timeBucket", typeof(DashboardQueryResult))]
    [DataRow("manifest", typeof(PanelManifestResult))]
    public void DesktopPreservesDashboardResponseOnItsWayToWebView(string name, Type type)
    {
        JsonNode sample = ReadSample(name);
        JsonNode expected = sample["response"]!["result"]!;
        object? result = expected.Deserialize(type, Options);
        JsonNode? actual = JsonSerializer.SerializeToNode(result, type, Options);
        Assert.IsTrue(JsonNode.DeepEquals(expected, actual), $"{name}: {actual}");
    }

    [TestMethod]
    public void QueryKindAndBucketSurviveTheDesktopBridge()
    {
        ExecuteDashboardQueryParams records = ReadSample("query-record-projection")["params"]!
            .Deserialize<ExecuteDashboardQueryParams>(Options)!;
        var recordQuery = Assert.IsInstanceOfType<DashboardRecordQuery>(records.Query);
        CollectionAssert.AreEqual(new[] { "title", "missing" }, recordQuery.Fields.ToArray());
        Assert.AreEqual(1, recordQuery.Limit);

        ExecuteDashboardQueryParams aggregate = ReadSample("timeBucket")["params"]!
            .Deserialize<ExecuteDashboardQueryParams>(Options)!;
        var grouped = Assert.IsInstanceOfType<DashboardAggregateQuery>(aggregate.Query);
        Assert.AreEqual(new DashboardTimeBucket("date", "week"), grouped.TimeBucket);
        Assert.AreEqual(new DashboardMeasure("total", DashboardAggregates.Count), grouped.Measures.Single());
        JsonNode forwarded = JsonSerializer.SerializeToNode(aggregate, Options)!["query"]!;
        Assert.AreEqual("aggregate", (string?)forwarded["kind"]);
        Assert.IsFalse(forwarded.AsObject().ContainsKey("filters"));
    }

    private static JsonNode ReadSample(string name)
    {
        string relative = Path.Combine("contracts", "v2", "dashboard-python-oracle.json");
        DirectoryInfo? root = new(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, relative)))
            root = root.Parent;
        Assert.IsNotNull(root);
        JsonNode fixture = JsonNode.Parse(File.ReadAllText(Path.Combine(root.FullName, relative)))!;
        return fixture["cases"]!.AsArray().Single(row => (string?)row!["name"] == name)!;
    }
}
