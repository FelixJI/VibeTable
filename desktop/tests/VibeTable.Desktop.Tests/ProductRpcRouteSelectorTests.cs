using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class ProductRpcRouteSelectorTests
{
    [TestMethod]
    public void GeneratedPolicySelectsCurrentOwners()
    {
        var selector = new ProductRpcRouteSelector(
            ProductRpcCapabilityManifest.Default);

        foreach (string method in ProductDataRpcRegistry.RequestTypes)
        {
            Assert.IsTrue(ProductDataRpcRegistry.TryGet(
                method,
                out ProductDataRpcEndpoint endpoint));
            Assert.IsTrue(selector.TrySelectProduct(
                method,
                endpoint.CapabilityCatalog,
                out ProductRpcRoute route), method);
            Assert.AreEqual(method is "settings.readWorkCalendar" or "settings.commitWorkCalendar" or "contentProfile.commit" or "contentProfile.delete" or "contentProfile.load" or "recordDocumentLink.applyMatches" or "recordDocumentLink.previewMatches" or "recordDocumentLink.commit" or "recordDocumentLink.delete" or "recordDocumentLink.list" or "recordDocumentLink.listByDocument" or "recordDocumentLink.repair"
                or "materialGroup.listByDocument" or "materialGroup.commit" or "materialGroup.delete"
                or "relation.inspectPair" or "events.reconcile" or "field.change.apply" or "field.change.cancel" or "field.change.plan" or "field.change.status" or "field.recycleBin.list" or "field.settings.describe" or "file.list" or "formula.draft.validate" or "formula.preview" or "formula.validate" or "history.read" or "lookup.list" or "mutation.apply" or "mutation.preview" or "preset.list" or "preset.save" or "preset.delete" or "query.page" or "query.view" or "query.cursorOpen" or "query.cursorFetch" or "query.readRows" or "query.selectionOpen" or "query.validateSnapshot" or "schema.describe" or "schema.getTable" or "version.compare" or "version.create" or "version.delete" or "version.list" or "version.promote" or "version.save" or "schema.list"
                ? ProductRpcRoute.GoSidecar
                : method is "task.create" or "task.status" or "task.cancel" or "data.importHistory"
                    ? ProductRpcRoute.HostDataIo : ProductRpcRoute.PythonBff,
                route, method);
        }
        foreach (string method in RelationLookupRpcRegistry.RequestTypes)
        {
            Assert.IsTrue(selector.TrySelectRelation(method, out ProductRpcRoute route), method);
            Assert.AreEqual(method is "relation.applyDelta" or "relation.createTarget" or "relation.updateSingle" or "relation.searchTargets" or "relation.previewDelta" or "lookup.query" or "lookup.valuePage" or "lookup.draft.preview"
                ? ProductRpcRoute.GoSidecar : ProductRpcRoute.PythonBff, route, method);
        }
    }

    [TestMethod]
    public void SchemaFieldChangeMethodsSelectGoWithoutPythonFallback()
    {
        foreach (string method in new[]
                { "field.change.plan", "field.change.apply", "field.change.status",
                  "field.change.cancel", "field.recycleBin.list", "schema.table.create", "schema.delete" })
        {
            ProductRpcCapabilityCatalog catalog = ProductDataRpcRegistry.TryGet(method, out var endpoint)
                ? endpoint.CapabilityCatalog
                : ProductRpcCapabilityCatalog.Product;
            Assert.AreEqual(ProductRpcCapabilityCatalog.Product, catalog, method);
            Assert.IsTrue(ProductRpcRouteSelector.Default.TrySelectProduct(
                method, catalog, out ProductRpcRoute route), method);
            Assert.AreEqual(ProductRpcRoute.GoSidecar, route, method);
        }
    }

    [TestMethod]
    public void FormulaMethodsSelectGoWithoutPythonFallback()
    {
        foreach (string method in new[] { "formula.validate", "formula.draft.validate", "formula.preview" })
        {
            ProductRpcCapabilityCatalog catalog = ProductDataRpcRegistry.TryGet(method, out var endpoint)
                ? endpoint.CapabilityCatalog
                : ProductRpcCapabilityCatalog.Product;
            Assert.AreEqual(ProductRpcCapabilityCatalog.Product, catalog, method);
            Assert.IsTrue(ProductRpcRouteSelector.Default.TrySelectProduct(
                method, catalog, out ProductRpcRoute route), method);
            Assert.AreEqual(ProductRpcRoute.GoSidecar, route, method);
        }
    }

    [TestMethod]
    public void FieldSettingsDescriptionUsesItsDeclaredGoOwner()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet(
            "field.settings.describe", out ProductDataRpcEndpoint endpoint));
        Assert.AreEqual(ProductRpcCapabilityCatalog.Product, endpoint.CapabilityCatalog);
        Assert.IsTrue(ProductRpcRouteSelector.Default.TrySelectProduct(
            endpoint.Type, endpoint.CapabilityCatalog, out ProductRpcRoute route));
        Assert.AreEqual(ProductRpcRoute.GoSidecar, route);
        Assert.IsFalse(new ProductRpcRouteSelector(Policy()).TrySelectProduct(
            endpoint.Type, endpoint.CapabilityCatalog, out _));
    }

    [TestMethod]
    public void ProductPolicyCanSelectGoForOneClosedProductMethod()
    {
        ProductRpcCapabilityManifest policy = Policy(
            new ProductRpcCapability(
                "query.page",
                "workspace",
                "rendererPublic",
                "product.query.page",
                "goSidecar",
                "read"));
        var selector = new ProductRpcRouteSelector(policy);

        Assert.IsTrue(selector.TrySelectProduct(
            "query.page",
            ProductRpcCapabilityCatalog.Product,
            out ProductRpcRoute route));
        Assert.AreEqual(ProductRpcRoute.GoSidecar, route);
    }

    [TestMethod]
    public void SelectorFailsClosedForMissingOrNonTransportOwner()
    {
        ProductRpcCapabilityManifest policy = Policy(
            Capability("schema.getTable", "wpfHost"),
            Capability("query.page", "pythonWorker"));
        var selector = new ProductRpcRouteSelector(policy);

        Assert.IsFalse(selector.TrySelectProduct(
            "schema.getTable",
            ProductRpcCapabilityCatalog.Product,
            out _));
        Assert.IsFalse(selector.TrySelectProduct(
            "query.page",
            ProductRpcCapabilityCatalog.Product,
            out _));
        Assert.IsFalse(selector.TrySelectProduct(
            "schema.describe",
            ProductRpcCapabilityCatalog.Product,
            out _));
    }

    [TestMethod]
    public void WorkspaceCatalogStaysOnPythonWithoutProductManifestEntry()
    {
        var selector = new ProductRpcRouteSelector(Policy());

        Assert.IsTrue(selector.TrySelectProduct(
            "field.change.status",
            ProductRpcCapabilityCatalog.Workspace,
            out ProductRpcRoute route));
        Assert.AreEqual(ProductRpcRoute.PythonBff, route);
    }

    [TestMethod]
    [DataRow("lookup.valuePage")]
    [DataRow("relation.searchTargets")]
    [DataRow("relation.previewDelta")]
    [DataRow("lookup.query")]
    public void RelationPolicySelectsItsDeclaredTransportOwner(string method)
    {
        var selector = new ProductRpcRouteSelector(Policy(
            Capability(method, "goSidecar")));

        Assert.IsTrue(selector.TrySelectRelation(method, out ProductRpcRoute route));
        Assert.AreEqual(ProductRpcRoute.GoSidecar, route);
        Assert.IsFalse(selector.TrySelectRelation("history.previewRestore", out _));
    }

    private static ProductRpcCapability Capability(string method, string owner)
        => new(
            method,
            "workspace",
            "rendererPublic",
            $"product.{method}",
            owner,
            "read");

    private static ProductRpcCapabilityManifest Policy(
        params ProductRpcCapability[] capabilities)
        => ProductRpcCapabilityManifest.CreateForTests(capabilities);
}
