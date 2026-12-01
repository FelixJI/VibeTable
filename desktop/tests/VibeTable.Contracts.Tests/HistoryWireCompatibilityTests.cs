using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VibeTable.Contracts.Tests;

[TestClass]
public sealed class HistoryWireCompatibilityTests
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    [TestMethod]
    [DataRow("read", "unicode-filters", typeof(ReadChangeSetsParams), typeof(HistoryPage))]
    [DataRow("read", "optional-null", typeof(ReadChangeSetsParams), typeof(HistoryPage))]
    [DataRow("restore", "history.previewRestore/cell", typeof(PreviewRestoreParams), typeof(RestorePreview))]
    [DataRow("restore", "history.previewRestore/null-field", typeof(PreviewRestoreParams), typeof(RestorePreview))]
    [DataRow("restore", "history.applyRestore/valid", typeof(ApplyRestoreParams), typeof(RestoreResult))]
    public void DesktopCanExchangeGoldenHistoryRequestsAndResponses(
        string family, string caseName, Type requestType, Type responseType)
    {
        // These fixtures are produced by the reference Python service and are
        // also used by the Go owner. Preserve its payload all the way back to
        // the WebView, including Unicode filters and nested revision groups.
        string relative = Path.Combine("contracts", "v2", "fixtures", $"history-{family}-python-parity.json");
        DirectoryInfo? root = new(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, relative)))
            root = root.Parent;
        Assert.IsNotNull(root);
        JsonNode fixture = JsonNode.Parse(File.ReadAllText(Path.Combine(root.FullName, relative)))!;
        JsonNode sample = fixture["cases"]!.AsArray().Single(row => (string?)row!["name"] == caseName)!;
        AssertRoundTrip(JsonNode.Parse((string)sample["paramsJson"]!)!, requestType);
        AssertRoundTrip(sample["pythonResponse"]!["result"]!, responseType);
    }

    private static void AssertRoundTrip(JsonNode expected, Type type)
    {
        object? payload = expected.Deserialize(type, Options);
        Assert.IsNotNull(payload);
        JsonNode? projected = JsonSerializer.SerializeToNode(payload, type, Options);
        Assert.IsTrue(JsonNode.DeepEquals(expected, projected), $"{type.Name}: {projected}");
    }
}
