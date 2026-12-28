using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class LocalSheetSourceTests
{
    [TestMethod]
    public async Task NativePreviewAndPlanShareTheFrozenValuesAndSortedPositions()
    {
        using var file = JsonDocument.Parse(JsonSerializer.Serialize(new
        {
            sheet = "签收",
            headers = Enumerable.Range(1, 12).Select(n => $"字段{n}"),
            rows = Enumerable.Range(1, 13).Select(n => Enumerable.Range(1, 12)
                .Select(column => column == 12 ? null : $"{n:D3}，{column}\n后续 ")),
        }));
        using var connection = LocalSheetSource.Parse("xlsx", "交接.xlsx", file.RootElement, default);
        file.Dispose();
        Assert.AreEqual("签收", connection.Sample!.Sheet);
        Assert.AreEqual(13, connection.Sample.Total);
        Assert.AreEqual(5, connection.Sample.Rows.Length);
        Assert.AreEqual("001，1\n后续 ", connection.Sample.Rows[0][0]);
        Assert.IsNull(connection.Sample.Rows[0][11]);
        Assert.AreEqual("交接", connection.Tables.Single().Name);
        Assert.Throws<ArgumentException>(() => connection.CreateProvider(["unknown"]));
        using var provider = connection.CreateProvider(["sheet"]);
        var source = await provider.ReadAsync(default);
        var table = source.Tables.Single();
        Assert.AreEqual("xlsx", source.Provider);
        Assert.AreEqual("交接.xlsx", source.DisplayName);
        Assert.AreEqual("snapshot", source.ReadWindow.Consistency);
        Assert.AreEqual("字段10", table.Fields.OrderBy(f => f.Id, StringComparer.Ordinal).ElementAt(9).Name);
        Assert.AreEqual(table.Fields[0].Id, table.PrimaryFieldId);
        Assert.IsTrue(table.Fields.All(field => field.Kind == "text" && !field.Required));
        var tenth = table.Records.OrderBy(r => r.Id, StringComparer.Ordinal).ElementAt(9);
        Assert.AreEqual("010，10\n后续 ", tenth.Values[table.Fields[9].Id].GetString());
        Assert.AreEqual(JsonValueKind.Null, tenth.Values[table.Fields[11].Id].ValueKind);
        using var second = connection.CreateProvider(["sheet"]);
        var observation = await second.ObserveAsync(default);
        Assert.AreEqual(source.Version, observation.Version);
        Assert.AreEqual(table.Version, observation.TableVersions[table.Id]);
    }

    [TestMethod]
    [DataRow("""{"sheet":"extra","headers":["id"],"rows":[["001"]]}""")]
    [DataRow("""{"sheet":null,"headers":["id","ID"],"rows":[]}""")]
    [DataRow("""{"sheet":null,"headers":["id"],"rows":[[1]]}""")]
    [DataRow("""{"sheet":null,"headers":["id"],"rows":[["001","extra"]]}""")]
    [DataRow("""{"sheet":null,"headers":["id"],"rows":[[]]}""")]
    public void WorkerRepliesWithAmbiguousSourceOrCellsCannotBeConfirmed(string reply)
    {
        using var file = JsonDocument.Parse(reply);
        Assert.Throws<JsonException>(() => LocalSheetSource.Parse("csv", "合同.csv", file.RootElement, default));
    }
}
