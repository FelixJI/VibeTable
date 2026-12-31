using System.Text.Json;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class ProductRpcCapabilityManifestTests
{
    [TestMethod]
    public void ProductSidecarRegistrationsAreGoOwnedSortedAndDefensive()
    {
        ProductRpcCapabilityManifest manifest =
            ProductRpcCapabilityManifest.CreateForTests(
                new ProductRpcCapability(
                    "query.z", "workspace", "rendererPublic",
                    "schema.query", "goSidecar", "read"),
                new ProductRpcCapability(
                    "query.python", "workspace", "rendererPublic",
                    "schema.query", "pythonBff", "read"),
                new ProductRpcCapability(
                    "query.a", "global", "rendererPublic",
                    "schema.query", "goSidecar", "read"));

        IReadOnlyList<ProductSidecarRegistration> registrations =
            manifest.GetProductSidecarRegistrations();

        CollectionAssert.AreEqual(
            new[] { "query.a:global", "query.z:workspace" },
            registrations.Select(item => $"{item.Method}:{item.Scope}").ToArray());
        Assert.IsFalse(registrations is ProductSidecarRegistration[]);
    }

    [TestMethod]
    public void GeneratedManifestProvidesClosedRouteLookupForCurrentOwners()
    {
        ProductRpcCapabilityManifest manifest = ProductRpcCapabilityManifest.Default;

        Assert.IsTrue(manifest.TryGet("schema.getTable", out ProductRpcCapability capability));
        Assert.AreEqual("workspace", capability.Scope);
        Assert.AreEqual("rendererPublic", capability.Audience);
        Assert.AreEqual("goSidecar", capability.Owner);
        Assert.AreEqual("read", capability.Effect);
        Assert.IsFalse(manifest.TryGet("schema.unknown", out _));
        Assert.IsTrue(manifest.TryGetEvent("data.changed", out ProductEventCapability dataChanged));
        Assert.AreEqual("notification", dataChanged.Effect);
        Assert.AreEqual("goSidecar", dataChanged.Owner);
        Assert.IsTrue(manifest.TryGetEvent("realtime.recovered", out ProductEventCapability recovery));
        Assert.AreEqual("goSidecar", recovery.Owner);
        Assert.IsFalse(manifest.TryGetEvent("data.unknown", out _));
        CollectionAssert.AreEqual(
            new[]
            {
                "contentProfile.commit:workspace",
                "contentProfile.delete:workspace",
                "contentProfile.load:workspace",
                "events.reconcile:workspace",
                "field.change.apply:workspace",
                "field.change.cancel:workspace",
                "field.change.plan:workspace",
                "field.change.status:workspace",
                "field.recycleBin.list:workspace",
                "field.settings.describe:workspace",
                "file.list:workspace",
                "formula.draft.validate:workspace",
                "formula.preview:workspace",
                "formula.validate:workspace",
                "history.applyRestore:workspace",
                "history.previewRestore:workspace",
                "history.read:workspace",
                "insights.dashboardQueryLimits:workspace",
                "insights.deleteDashboardWorkspace:workspace",
                "insights.executeDashboardQuery:workspace",
                "insights.listDashboards:workspace",
                "insights.panelManifest:workspace",
                "insights.readDashboardWorkspace:workspace",
                "insights.saveDashboardDraft:workspace",
                "interface.commit:workspace",
                "interface.delete:workspace",
                "interface.list:workspace",
                "interface.load:workspace",
                "legacyLayout.snapshot:workspace",
                "lookup.draft.preview:workspace",
                "lookup.list:workspace",
                "lookup.query:workspace",
                "lookup.valuePage:workspace",
                "materialGroup.commit:workspace",
                "materialGroup.delete:workspace",
                "materialGroup.listByDocument:workspace",
                "mutation.apply:workspace",
                "mutation.preview:workspace",
                "plugin.fieldProtection.describe:workspace",
                "plugin.fieldProtection.enable:workspace",
                "plugin.fieldProtection.list:workspace",
                "plugin.fieldProtection.release:workspace",
                "plugin.listAudit:workspace",
                "plugin.listAuditPage:workspace",
                "plugin.listCatalog:workspace",
                "plugin.listPendingCleanup:workspace",
                "plugin.setEnabled:workspace",
                "pluginPreservation.snapshot:workspace",
                "preset.delete:workspace",
                "preset.list:workspace",
                "preset.save:workspace",
                "query.cursorFetch:workspace",
                "query.cursorOpen:workspace",
                "query.page:workspace",
                "query.readRows:workspace",
                "query.selectionOpen:workspace",
                "query.validateSnapshot:workspace",
                "query.view:workspace",
                "recordDocumentLink.applyMatches:workspace",
                "recordDocumentLink.commit:workspace",
                "recordDocumentLink.delete:workspace",
                "recordDocumentLink.list:workspace",
                "recordDocumentLink.listByDocument:workspace",
                "recordDocumentLink.previewMatches:workspace",
                "recordDocumentLink.repair:workspace",
                "relation.applyDelta:workspace",
                "relation.createTarget:workspace",
                "relation.inspectPair:workspace",
                "relation.previewDelta:workspace",
                "relation.searchTargets:workspace",
                "relation.updateSingle:workspace",
                "schema.delete:workspace",
                "schema.describe:workspace",
                "schema.getTable:workspace",
                "schema.list:workspace",
                "schema.table.create:workspace",
                "settings.commitWorkCalendar:workspace",
                "settings.readWorkCalendar:workspace",
                "table.applyPaste:workspace",
                "table.previewPaste:workspace",
                "version.compare:workspace",
                "version.create:workspace",
                "version.delete:workspace",
                "version.list:workspace",
                "version.promote:workspace",
                "version.save:workspace",
            },
            manifest.GetProductSidecarRegistrations()
                .Select(item => $"{item.Method}:{item.Scope}").ToArray());
        Assert.IsTrue(manifest.TryGet("history.read", out ProductRpcCapability historyRead));
        Assert.AreEqual("goSidecar", historyRead.Owner);
        Assert.IsTrue(manifest.TryGet("plugin.fieldProtection.enable", out ProductRpcCapability protectionEnable));
        Assert.AreEqual("hostOnly", protectionEnable.Audience);
        Assert.AreEqual("plugin.protection", protectionEnable.CapabilityId);
        Assert.AreEqual("goSidecar", protectionEnable.Owner);
        Assert.AreEqual("write", protectionEnable.Effect);
        Assert.IsTrue(manifest.TryGet("plugin.fieldProtection.describe", out ProductRpcCapability protectionDescribe));
        Assert.AreEqual("read", protectionDescribe.Effect);
        Assert.AreEqual("hostOnly", protectionDescribe.Audience);
    }

    [TestMethod]
    [DataRow("materialGroup.listByDocument", "read")]
    [DataRow("materialGroup.commit", "write")]
    [DataRow("materialGroup.delete", "write")]
    public void MaterialGroupUsesWorkspaceContentModel(string method, string effect)
    {
        Assert.IsTrue(ProductRpcCapabilityManifest.Default.TryGet(method, out var capability));
        Assert.AreEqual(new ProductRpcCapability(
            method, "workspace", "rendererPublic", "content.model", "goSidecar", effect), capability);
        Assert.IsTrue(ProductDataRpcRegistry.TryGet(method, out var endpoint));
        Assert.AreEqual(effect == "write", endpoint.MutatesWorkspace);
    }

    [TestMethod]
    public void ParserRejectsUnknownCapabilityFields()
    {
        const string source = """
            {"contractVersion":"2.0","rpcMethods":[],"eventTopics":[],"unknown":true}
            """;

        Assert.ThrowsExactly<JsonException>(() => ProductRpcCapabilityManifest.Parse(source));
    }

    [TestMethod]
    public void ParserRejectsDuplicateEventTopics()
    {
        const string source = """
            {"contractVersion":"2.0","rpcMethods":[],"eventTopics":[
              {"topic":"data.changed","scope":"workspace","audience":"rendererPublic","capabilityId":"realtime","owner":"pythonBff","effect":"notification"},
              {"topic":"data.changed","scope":"workspace","audience":"rendererPublic","capabilityId":"realtime","owner":"pythonBff","effect":"notification"}
            ]}
            """;

        Assert.ThrowsExactly<JsonException>(() => ProductRpcCapabilityManifest.Parse(source));
    }

    [TestMethod]
    public void TestFactoryRejectsInvalidAndDuplicateCapabilities()
    {
        Assert.ThrowsExactly<ArgumentException>(() => ProductRpcCapabilityManifest.CreateForTests(
            new ProductRpcCapability("schema.getTable", "workspace", "invalid", "schema", "pythonBff", "read")));
        Assert.ThrowsExactly<ArgumentException>(() => ProductRpcCapabilityManifest.CreateForTests(
            new ProductRpcCapability("schema.getTable", "workspace", "rendererPublic", "schema", "pythonBff", "read"),
            new ProductRpcCapability("schema.getTable", "workspace", "rendererPublic", "schema", "pythonBff", "read")));
        Assert.ThrowsExactly<ArgumentException>(() => ProductRpcCapabilityManifest.CreateForTests(
            Array.Empty<ProductRpcCapability>(),
            [new ProductEventCapability("", "workspace", "rendererPublic", "realtime", "pythonBff", "notification")]));
        Assert.ThrowsExactly<ArgumentException>(() => ProductRpcCapabilityManifest.CreateForTests(
            Array.Empty<ProductRpcCapability>(),
            [
                new ProductEventCapability("data.changed", "workspace", "rendererPublic", "realtime", "pythonBff", "notification"),
                new ProductEventCapability("data.changed", "workspace", "rendererPublic", "realtime", "pythonBff", "notification"),
            ]));
    }
}
