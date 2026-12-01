using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace VibeTable.Contracts.Tests;

[TestClass]
public sealed class TableWireCompatibilityTests
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    // Both sides consume these shared fixtures. In particular, row keys and
    // nullable values must survive the desktop hop without string coercion.
    [TestMethod]
    [DataRow("table-d2-settings-contracts", "deviceSettings", typeof(DeviceSettings))]
    [DataRow("table-d2-settings-contracts", "sharedSettings.params", typeof(ReadSharedSettingsParams))]
    [DataRow("table-d2-settings-contracts", "sharedSettings.result", typeof(SharedSettingsResult))]
    [DataRow("table-d2-settings-contracts", "commands.catalog", typeof(CommandsResult))]
    [DataRow("table-d2-settings-contracts", "commands.runResult", typeof(CommandResult))]
    [DataRow("table-d2-settings-contracts", "shortcuts.entry", typeof(ShortcutEntry))]
    [DataRow("table-b2-paste-contracts", "preview.params", typeof(PreviewPasteParams))]
    [DataRow("table-b2-paste-contracts", "preview.plan", typeof(PastePlan))]
    [DataRow("table-b2-paste-contracts", "applyCommitted.params", typeof(ApplyPasteParams))]
    [DataRow("table-b2-paste-contracts", "applyCommitted.result", typeof(ApplyPasteResult))]
    [DataRow("table-b2-paste-contracts", "applyConflict.result", typeof(ApplyPasteResult))]
    [DataRow("table-b2-paste-contracts", "applyPending.result", typeof(ApplyPasteResult))]
    [DataRow("selection-snapshot", "", typeof(SelectionSnapshot))]
    [DataRow("table-mutation-results", "insertRow", typeof(InsertRowResult))]
    [DataRow("table-mutation-results", "deleteRows", typeof(DeleteRowsResult))]
    [DataRow("table-mutation-results", "readRows", typeof(ReadRowsResult))]
    [DataRow("table-c1-data-io-contracts", "pathGrant.descriptor", typeof(SessionPathGrant))]
    [DataRow("table-c1-data-io-contracts", "taskRuntime.createParams", typeof(CreateTaskParams))]
    [DataRow("table-c1-data-io-contracts", "applyImport.params", typeof(ApplyImportParams))]
    [DataRow("table-c1-data-io-contracts", "applyImport.result", typeof(ApplyImportResult))]
    [DataRow("table-c1-data-io-contracts", "export.params", typeof(ExportParams))]
    [DataRow("table-c1-data-io-contracts", "export.result", typeof(ExportResult))]
    public void ForwardingTypedPayloadRetainsTheSharedWireRepresentation(string file, string key, Type type)
    {
        string path = Path.Combine(AppContext.BaseDirectory, "fixtures", $"{file}.json");
        JsonNode expected = JsonNode.Parse(File.ReadAllText(path))!;
        foreach (string part in key.Split('.', StringSplitOptions.RemoveEmptyEntries))
        {
            expected = expected[part]!;
        }
        object? received = expected.Deserialize(type, Options);
        Assert.IsNotNull(received);
        JsonNode? forwarded = JsonSerializer.SerializeToNode(received, type, Options);
        Assert.IsTrue(JsonNode.DeepEquals(expected, forwarded), $"{file}/{key}: {forwarded}");
    }
}
