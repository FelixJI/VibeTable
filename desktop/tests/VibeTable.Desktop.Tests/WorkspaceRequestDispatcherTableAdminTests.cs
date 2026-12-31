using System.Text.Json;
using System.Threading.Channels;
using VibeTable.Contracts;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.Rpc;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class WorkspaceTableRequestControllerTests
{
    private const string DocumentLedgerRequest = "tableAdmin.createFromDocumentsRequested";
    private const string DocumentLedgerItem = """
        {"documentId":"a98b4e29-d29b-4d22-8795-a59a22f482a1","expectedRevisionId":"e7542bc1-af28-4330-8787-128c04b73f43","expectedPath":"资料/原件.pdf","versionLabel":"r2"}
        """;
    private const string DocumentLedgerFields = """
        "displayName":"原件台账","documentSource":{"language":"zh-CN","items":[
        """ + DocumentLedgerItem + "]}";
    private const string DocumentLedgerPayload = "{" + DocumentLedgerFields + "}";

    [TestMethod]
    public async Task CreateFromDocuments_ForwardsTheSelectionAndPublishesVerifiedTable()
    {
        var transport = new SchemaCaptureTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var tables = new FakeTableRpcGateway
        {
            ListTablesResult = new TableSummary(
                ["tbl_created"], [], new Dictionary<string, string> { ["tbl_created"] = "原件台账" }),
        };
        var controller = new WorkspaceTableRequestController(new TableWorkspaceService(tables),
            new FakeDatabasePicker("db"), sink, () => gateway, NoDatabaseOpenRoute.Instance);
        JsonElement payload = JsonElement.Parse(DocumentLedgerPayload);

        await controller.DispatchAsync(new RoutedWebRequest(DocumentLedgerRequest, "create-ledger", payload, ""));

        var call = transport.Calls.Single();
        Assert.AreEqual("schema.table.create", call.Method);
        JsonElement intent = call.Parameters;
        CollectionAssert.AreEquivalent(new[] { "displayName", "operationId", "actor", "documentSource" },
            intent.EnumerateObject().Select(property => property.Name).ToArray());
        Assert.AreEqual("原件台账", intent.GetProperty("displayName").GetString());
        StringAssert.StartsWith(intent.GetProperty("operationId").GetString(), "table-create-");
        Assert.AreEqual("desktop-host", intent.GetProperty("actor").GetProperty("id").GetString());
        Assert.AreEqual("host", intent.GetProperty("actor").GetProperty("kind").GetString());
        Assert.IsTrue(JsonElement.DeepEquals(
            payload.GetProperty("documentSource"), intent.GetProperty("documentSource")));

        Assert.HasCount(2, sink.Replies);
        var response = sink.Replies[0];
        var broadcast = sink.Replies[1];
        Assert.AreEqual("database.collectionsChanged", response.Type);
        Assert.AreEqual("create-ledger", response.RequestId);
        Assert.AreEqual("tbl_created",
            JsonSerializer.SerializeToElement(response.Payload).GetProperty("createdTableId").GetString());
        Assert.AreEqual("database.collectionsChanged", broadcast.Type);
        Assert.IsNull(broadcast.RequestId);
        Assert.IsFalse(JsonSerializer.SerializeToElement(broadcast.Payload).TryGetProperty("createdTableId", out _));
    }

    [TestMethod]
    [DataRow(DocumentLedgerRequest, """{"displayName":"Ledger"}""")]
    [DataRow(DocumentLedgerRequest, """{"displayName":"Ledger","documentSource":null}""")]
    [DataRow(DocumentLedgerRequest, """{"displayName":"Ledger","documentSource":{"language":"en-US","items":[]}}""")]
    [DataRow(DocumentLedgerRequest, """{"displayName":"Ledger","documentSource":{"language":"en-US","items":[""" + DocumentLedgerItem + "," + DocumentLedgerItem + "]}}")]
    [DataRow(DocumentLedgerRequest, "{" + DocumentLedgerFields + ""","copyRecords":false}""")]
    [DataRow(DocumentLedgerRequest, "{" + DocumentLedgerFields + ""","operationId":"renderer"}""")]
    [DataRow("tableAdmin.createRequested", DocumentLedgerPayload)]
    [DataRow("tableAdmin.duplicateRequested", "{" + DocumentLedgerFields + ""","collection":"original"}""")]
    public async Task CreateFromDocuments_RejectsInvalidOrMixedModesBeforeGatewayLookup(string type, string payload)
    {
        int lookups = 0;
        var sink = new FakeWebReplySink();
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(new FakeTableRpcGateway()),
            new FakeDatabasePicker("db"), sink, () => { lookups++; return null; },
            NoDatabaseOpenRoute.Instance);

        await controller.DispatchAsync(new RoutedWebRequest(type, "invalid-ledger", JsonElement.Parse(payload), ""));

        Assert.AreEqual(0, lookups);
        var failure = sink.Replies.Single();
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual("invalid-ledger", failure.RequestId);
        Assert.AreEqual("BAD_PAYLOAD", JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
    }

    [TestMethod]
    [DataRow("schema.table.document_source_changed", "TABLE_DOCUMENT_SOURCE_CHANGED")]
    [DataRow("schema.table.document_pin_unavailable", "TABLE_DOCUMENT_PIN_UNAVAILABLE")]
    [DataRow("schema.table.display_name_duplicate", "TABLE_NAME_DUPLICATE")]
    public async Task CreateFromDocuments_MapsAuthorityFailures(string authorityCode, string webCode)
    {
        var transport = new SchemaCaptureTransport { CreateTableProductError = authorityCode };
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(new FakeTableRpcGateway()),
            new FakeDatabasePicker("db"), sink, () => gateway, NoDatabaseOpenRoute.Instance);

        await controller.DispatchAsync(new RoutedWebRequest(
            DocumentLedgerRequest, "rejected-ledger", JsonElement.Parse(DocumentLedgerPayload), ""));

        var failure = sink.Replies.Single();
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual("rejected-ledger", failure.RequestId);
        Assert.AreEqual(webCode, JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
    }

    [TestMethod]
    [DataRow("displayName")]
    [DataRow("operationId")]
    [DataRow("catalog")]
    [DataRow("catalogName")]
    public async Task CreateFromDocuments_RejectsUnconfirmedReceipts(string mismatch)
    {
        var transport = new SchemaCaptureTransport
        {
            CreateTableReceiptDisplayName = mismatch == "displayName" ? "Wrong name" : null,
            CreateTableReceiptOperationId = mismatch == "operationId" ? "Wrong operation" : null,
        };
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var tables = new FakeTableRpcGateway
        {
            ListTablesResult = mismatch == "catalog"
                ? new TableSummary([], [], TestDisplayNames.For())
                : new TableSummary(["tbl_created"], [], new Dictionary<string, string>
                {
                    ["tbl_created"] = mismatch == "catalogName" ? "Wrong name" : "原件台账",
                }),
        };
        var controller = new WorkspaceTableRequestController(new TableWorkspaceService(tables),
            new FakeDatabasePicker("db"), sink, () => gateway, NoDatabaseOpenRoute.Instance);

        await controller.DispatchAsync(new RoutedWebRequest(
            DocumentLedgerRequest, "unconfirmed-ledger", JsonElement.Parse(DocumentLedgerPayload), ""));

        var failure = sink.Replies.Single();
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual("unconfirmed-ledger", failure.RequestId);
        Assert.AreEqual("SCHEMA_APPLY_FAILED", JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
    }

    [TestMethod]
    [DataRow("tableAdmin.createRequested", "refresh")]
    [DataRow("tableAdmin.duplicateRequested", "missing")]
    [DataRow("tableAdmin.createRequested", "operation")]
    [DataRow("tableAdmin.duplicateRequested", "name")]
    [DataRow("tableAdmin.createRequested", "renamed")]
    public async Task VerifyCreation_OnlyConfirmsTheOriginalReceiptWithoutRepeatingTheWrite(
        string type, string fault)
    {
        int reads = 0;
        var transport = new SchemaCaptureTransport
        {
            CreateTableReceiptOperationId = fault == "operation" ? "another" : null,
            CreateTableReceiptDisplayName = fault == "name" ? "another" : null,
        };
        var tables = new FakeTableRpcGateway
        {
            ListTablesOverride = _ =>
            {
                reads++;
                if (reads == 1 && fault == "refresh") throw new InvalidOperationException();
                if (reads == 1 && fault == "missing")
                    return Task.FromResult(new TableSummary([], [], TestDisplayNames.For()));
                return Task.FromResult(new TableSummary(["source", "tbl_created"], [],
                    new Dictionary<string, string>
                    {
                        ["source"] = "Original",
                        ["tbl_created"] = fault == "renamed" ? "Other" : "Orders",
                    }));
            },
        };
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var controller = new WorkspaceTableRequestController(new TableWorkspaceService(tables),
            new FakeDatabasePicker("db"), sink, () => gateway, NoDatabaseOpenRoute.Instance);

        await controller.DispatchAsync(new RoutedWebRequest(type, "create-order",
            JsonSerializer.SerializeToElement(new { displayName = "Orders", collection = "source" }), ""));
        var failure = sink.Replies.Single();
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual("TABLE_CREATE_UNCONFIRMED",
            JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());

        async Task<JsonElement> Verify(string requestId, string original)
        {
            await controller.DispatchAsync(new RoutedWebRequest("tableAdmin.verifyCreateRequested", requestId,
                JsonSerializer.SerializeToElement(new { createRequestId = original }), ""));
            var result = sink.Replies.Single(reply => reply.RequestId == requestId);
            Assert.AreEqual("database.collectionsChanged", result.Type);
            JsonElement payload = JsonSerializer.SerializeToElement(result.Payload);
            Assert.AreEqual(2, payload.GetProperty("tables").GetArrayLength());
            return payload;
        }

        var unrelated = await Verify("check-other", "other-create");
        Assert.IsFalse(unrelated.TryGetProperty("createdTableId", out _));
        var verified = await Verify("check-original", "create-order");
        if (fault is "refresh" or "missing")
            Assert.AreEqual("tbl_created", verified.GetProperty("createdTableId").GetString());
        else
            Assert.IsFalse(verified.TryGetProperty("createdTableId", out _));
        Assert.AreEqual("schema.table.create", transport.Calls.Single().Method);
        Assert.IsFalse(sink.Replies.Where(reply => reply.RequestId is null).Any(
            reply => JsonSerializer.SerializeToElement(reply.Payload).TryGetProperty("createdTableId", out _)));
    }

    [TestMethod]
    public async Task DeleteTableUsesAuthorityRevisionBeforePublishingTheNewCatalog()
    {
        var transport = new SchemaCaptureTransport();
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var tables = new FakeTableRpcGateway
        {
            ListTablesResult = new TableSummary(["remaining"], [], new Dictionary<string, string> { ["remaining"] = "Remaining" }),
        };
        var controller = new WorkspaceTableRequestController(new TableWorkspaceService(tables),
            new FakeDatabasePicker("local://configured"), sink, () => gateway, NoDatabaseOpenRoute.Instance);
        await controller.DispatchAsync(new RoutedWebRequest("tableAdmin.deleteRequested", "delete-orders",
            JsonSerializer.SerializeToElement(new { collection = "orders", expectedRevision = "obsolete" }), ""));

        CollectionAssert.AreEqual(new[] { "schema.getTable", "schema.delete" }, transport.Calls.Select(call => call.Method).ToArray());
        var deletion = transport.Calls[1].Parameters;
        Assert.AreEqual("orders", deletion.GetProperty("tableId").GetString());
        Assert.AreEqual("schema_1", deletion.GetProperty("expectedRevision").GetString());
        var published = sink.Replies.ToArray();
        Assert.HasCount(2, published);
        Assert.IsTrue(published.All(reply => reply.Type == "database.collectionsChanged"));
        Assert.AreEqual("delete-orders", published[0].RequestId);
        var completed = JsonSerializer.SerializeToElement(published[0].Payload);
        Assert.AreEqual("orders", completed.GetProperty("deletedTableId").GetString());
        Assert.IsNull(published[1].RequestId);
        var broadcast = JsonSerializer.SerializeToElement(published[1].Payload);
        Assert.AreEqual("remaining", broadcast.GetProperty("tables")[0].GetString());
        Assert.IsFalse(broadcast.TryGetProperty("deletedTableId", out _));
    }

    [TestMethod]
    [DataRow("tableAdmin.duplicateRequested", "schema.table.create", -32150, "TABLE_DUPLICATE_UNSUPPORTED")]
    [DataRow("tableAdmin.createRequested", "schema.table.create", -32603, "SCHEMA_APPLY_FAILED")]
    [DataRow("tableAdmin.deleteRequested", "schema.delete", -32602, "BAD_PAYLOAD")]
    [DataRow("tableAdmin.deleteRequested", "schema.delete", -32603, "SCHEMA_DELETE_FAILED")]
    public async Task FailedSchemaMutationPublishesNoCatalogAndAllowsALaterRequest(
        string requestType, string method, int rpcError, string expectedCode)
    {
        var transport = new SchemaCaptureTransport();
        if (rpcError == -32150)
            transport.CreateTableProductError = "schema.table.duplicate_unsupported";
        else
            transport.Failure = (method, rpcError);
        await using var client = new JsonRpcClient(transport);
        using var gateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var tables = new FakeTableRpcGateway
        {
            ListTablesResult = new TableSummary(["tbl_created"], [], new Dictionary<string, string> { ["tbl_created"] = "Copy" }),
        };
        var controller = new WorkspaceTableRequestController(new TableWorkspaceService(tables), new FakeDatabasePicker("local://configured"),
            sink, () => gateway, NoDatabaseOpenRoute.Instance);
        var intent = JsonSerializer.SerializeToElement(new { displayName = "Copy", collection = "original" });
        await controller.DispatchAsync(new RoutedWebRequest(requestType, "failed", intent, ""));
        var failure = sink.Replies.Single();
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual("failed", failure.RequestId);
        Assert.AreEqual(expectedCode, JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());

        transport.Failure = null;
        transport.CreateTableProductError = null;
        await controller.DispatchAsync(new RoutedWebRequest("tableAdmin.createRequested", "retry", intent, ""));
        var recovery = sink.Replies.Single(reply => reply.RequestId == "retry");
        Assert.AreEqual("database.collectionsChanged", recovery.Type);
        Assert.AreEqual("tbl_created", JsonSerializer.SerializeToElement(recovery.Payload).GetProperty("createdTableId").GetString());
    }

    [TestMethod]
    public async Task CreateTable_MapsAuthorityDuplicateNameToAFriendlyFailure()
    {
        var tableGateway = new FakeTableRpcGateway
        {
            ListTablesResult = new TableSummary(
                ["tbl_existing"],
                [],
                new Dictionary<string, string> { ["tbl_existing"] = "Orders" }),
        };
        var sink = new FakeWebReplySink();
        IProductDataRpcGateway? currentGateway = null;
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(tableGateway),
            new FakeDatabasePicker("local://configured"),
            sink,
            () => currentGateway,
            NoDatabaseOpenRoute.Instance);
        var transport = new SchemaCaptureTransport
        {
            CreateTableProductError = "schema.table.display_name_duplicate",
        };
        await using var client = new JsonRpcClient(transport);
        using var productGateway = new JsonRpcProductDataGateway(client);
        currentGateway = productGateway;

        await controller.DispatchAsync(new RoutedWebRequest(
            "tableAdmin.createRequested",
            "create-duplicate",
            JsonSerializer.SerializeToElement(new { displayName = "Orders" }),
            string.Empty));

        FakeWebReplySink.Reply? failure = await sink.WaitForFailedAsync();
        Assert.IsNotNull(failure);
        Assert.AreEqual("create-duplicate", failure.RequestId);
        string serialized = JsonSerializer.Serialize(failure.Payload);
        StringAssert.Contains(serialized, "TABLE_NAME_DUPLICATE");
        Assert.AreEqual(
            "同一工作区内已存在同名数据表，请修改名称后重试。",
            JsonElement.Parse(JsonSerializer.Serialize(failure.Payload))
                .GetProperty("message").GetString());
        Assert.IsFalse(serialized.Contains("SCHEMA_APPLY_FAILED"));
        Assert.IsFalse(sink.Replies.Any(reply => reply.Type == "database.collectionsChanged"));
    }

    [TestMethod]
    [DataRow(false, true, true)]
    [DataRow(true, true, true)]
    [DataRow(true, false, false)]
    [DataRow(true, false, true)]
    [DataRow(true, true, false)]
    public async Task CreateTable_IgnoresRendererIdentitiesAndUsesAnOpaqueTable(bool duplicate, bool copyRecords, bool copyViews)
    {
        var tableGateway = new FakeTableRpcGateway
        {
            ListTablesResult = new TableSummary(
                ["tbl_created"],
                Array.Empty<string>(),
                new Dictionary<string, string> { ["tbl_created"] = "Orders" }),
        };
        var sink = new FakeWebReplySink();
        IProductDataRpcGateway? currentGateway = null;
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(tableGateway),
            new FakeDatabasePicker("local://configured"),
            sink,
            () => currentGateway,
            NoDatabaseOpenRoute.Instance);
        var transport = new SchemaCaptureTransport();
        await using var client = new JsonRpcClient(transport);
        using var productGateway = new JsonRpcProductDataGateway(client);
        currentGateway = productGateway;
        JsonElement payload = JsonSerializer.SerializeToElement(new
        {
            displayName = "  Orders  ", collection = "tbl_source", copyRecords, copyViews,
            tableId = "renderer_controlled", physicalName = "renderer_controlled",
            fields = new[] { new { fieldId = "renderer_controlled" } },
        });

        await controller.DispatchAsync(new RoutedWebRequest(
            duplicate ? "tableAdmin.duplicateRequested" : "tableAdmin.createRequested",
            "create-1",
            payload,
            string.Empty));

        FakeWebReplySink.Reply? changed =
            await sink.WaitForAsync("database.collectionsChanged", 4_000);
        Assert.IsNotNull(changed);
        FakeWebReplySink.Reply[] collectionChanges = sink.Replies
            .Where(reply => reply.Type == "database.collectionsChanged")
            .ToArray();
        Assert.AreEqual(2, collectionChanges.Length);
        Assert.AreEqual("create-1", collectionChanges[0].RequestId);
        Assert.IsNull(collectionChanges[1].RequestId);
        string correlatedPayload = JsonSerializer.Serialize(
            collectionChanges[0].Payload);
        StringAssert.Contains(
            correlatedPayload,
            @"""createdTableId"":""tbl_created""");
        Assert.IsFalse(correlatedPayload.Contains(
            "deletedTableId",
            StringComparison.Ordinal));
        string broadcastPayload = JsonSerializer.Serialize(
            collectionChanges[1].Payload);
        Assert.IsFalse(broadcastPayload.Contains(
            "createdTableId",
            StringComparison.Ordinal));
        Assert.IsFalse(sink.Replies.Any(reply => reply.Type == "operation.failed"));

        var calls = transport.Calls;
        CollectionAssert.AreEqual(
            new[] { "schema.table.create" },
            calls.Select(call => call.Method).ToArray());
        JsonElement intent = calls[0].Parameters;
        Assert.AreEqual("Orders", intent.GetProperty("displayName").GetString());
        Assert.IsTrue(intent.GetProperty("operationId").GetString()!
            .StartsWith("table-create-", StringComparison.Ordinal));
        Assert.AreEqual("desktop-host", intent.GetProperty("actor").GetProperty("id").GetString());
        Assert.IsFalse(intent.TryGetProperty("tableId", out _));
        Assert.IsFalse(intent.TryGetProperty("physicalName", out _));
        Assert.IsFalse(intent.TryGetProperty("fields", out _));
        if (duplicate)
        {
            Assert.AreEqual("tbl_source", intent.GetProperty("sourceTableId").GetString());
            Assert.AreEqual(copyRecords, intent.GetProperty("copyRecords").GetBoolean());
            Assert.AreEqual(copyViews, intent.GetProperty("copyViews").GetBoolean());
        }
        else
            Assert.IsFalse(intent.TryGetProperty("sourceTableId", out _));
    }

    [TestMethod]
    public async Task CreateTable_RejectsInvalidDisplayNameBeforeBackendLookup()
    {
        var sink = new FakeWebReplySink();
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(new FakeTableRpcGateway()),
            new FakeDatabasePicker("local://configured"),
            sink,
            () => null,
            NoDatabaseOpenRoute.Instance);
        using var payload = JsonDocument.Parse(
            """{"displayName":"bad\u0001name"}""");

        await controller.DispatchAsync(new RoutedWebRequest(
            "tableAdmin.createRequested",
            "create-invalid",
            payload.RootElement.Clone(),
            string.Empty));

        FakeWebReplySink.Reply? failure = await sink.WaitForFailedAsync();
        Assert.IsNotNull(failure);
        string serialized = JsonSerializer.Serialize(failure.Payload);
        StringAssert.Contains(serialized, @"""code"":""BAD_PAYLOAD""");
    }

    [TestMethod]
    public async Task TableAdmin_RejectsMissingCorrelationBeforeBackendLookupOrBroadcast()
    {
        int gatewayLookups = 0;
        var sink = new FakeWebReplySink();
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(new FakeTableRpcGateway()),
            new FakeDatabasePicker("local://configured"),
            sink,
            () =>
            {
                gatewayLookups += 1;
                return null;
            },
            NoDatabaseOpenRoute.Instance);
        using var createPayload = JsonDocument.Parse("""{"displayName":"Orders"}""");
        using var deletePayload = JsonDocument.Parse("""{"collection":"tbl_orders"}""");

        await controller.DispatchAsync(new RoutedWebRequest(
            "tableAdmin.createRequested",
            null,
            createPayload.RootElement.Clone(),
            string.Empty));
        await controller.DispatchAsync(new RoutedWebRequest(
            "tableAdmin.deleteRequested",
            " ",
            deletePayload.RootElement.Clone(),
            string.Empty));

        Assert.AreEqual(0, gatewayLookups);
        Assert.AreEqual(0, sink.Replies.Count);
    }

    [TestMethod]
    [DataRow("tableAdmin.createRequested")]
    [DataRow(DocumentLedgerRequest)]
    [DataRow("tableAdmin.deleteRequested")]
    [DataRow("tableAdmin.verifyCreateRequested")]
    public async Task TableAdminRejectsAStaleEpochBeforeLookingUpTheGateway(string type)
    {
        var (manager, filter, root) = await PluginRequestDispatcherTests.OpenRetirementSessionAsync();
        try
        {
            int lookups = 0;
            var sink = new FakeWebReplySink();
            var controller = new WorkspaceTableRequestController(new TableWorkspaceService(new FakeTableRpcGateway()),
                new FakeDatabasePicker("db"), sink, () => { lookups++; return null; },
                NoDatabaseOpenRoute.Instance, sessionEnvelopeFilter: filter);
            JsonElement payload = type switch
            {
                DocumentLedgerRequest => JsonElement.Parse(DocumentLedgerPayload),
                "tableAdmin.verifyCreateRequested" => JsonSerializer.SerializeToElement(new { createRequestId = "create" }),
                "tableAdmin.createRequested" => JsonSerializer.SerializeToElement(new { displayName = "Orders" }),
                _ => JsonSerializer.SerializeToElement(new { collection = "tbl_orders" }),
            };
            await controller.DispatchAsync(new RoutedWebRequest(type, "stale-catalog", payload, "",
                new WorkspaceWireScope
                {
                    Scope = "workspace", WorkspaceId = manager.Current.WorkspaceId!.Value,
                    SessionEpoch = manager.Current.SessionEpoch + 1, OperationId = Guid.NewGuid(), Sequence = 1,
                }));
            Assert.AreEqual(0, lookups);
            Assert.HasCount(1, sink.Replies);
            StringAssert.Contains(JsonSerializer.Serialize(sink.Replies[0].Payload), "BAD_WORKSPACE_SCOPE");
        }
        finally
        {
            await manager.DisposeAsync();
            filter.Dispose();
            Directory.Delete(root, recursive: true);
        }
    }

    [TestMethod]
    public async Task CreateTableNativeDeadlineIncludesTheCatalogWaitAndLeavesNoPermitBehind()
    {
        var time = new ManualTimeProvider();
        int reads = 0;
        var tables = new FakeTableRpcGateway
        {
            ListTablesOverride = _ => { reads++; return Task.FromResult(new TableSummary([], [], TestDisplayNames.For())); },
        };
        var workspace = new TableWorkspaceService(tables);
        using var holder = workspace.BeginCatalogTurn();
        await holder.EnterAsync(CancellationToken.None);
        var sink = new FakeWebReplySink();
        await using var client = new JsonRpcClient(new SchemaCaptureTransport());
        using var gateway = new JsonRpcProductDataGateway(client);
        var controller = new WorkspaceTableRequestController(workspace, new FakeDatabasePicker("db"), sink,
            () => gateway, NoDatabaseOpenRoute.Instance, schemaLifecycleTimeout: TimeSpan.FromSeconds(5), timeProvider: time);
        Task create = controller.DispatchAsync(new RoutedWebRequest("tableAdmin.createRequested", "wait-timeout",
            JsonSerializer.SerializeToElement(new { displayName = "Orders" }), ""));
        await time.WaitForScheduledTimersAsync(1).WaitAsync(TimeSpan.FromSeconds(2));
        time.Advance(TimeSpan.FromSeconds(5));
        await create.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.AreEqual(0, reads);
        Assert.HasCount(1, sink.Replies);
        StringAssert.Contains(JsonSerializer.Serialize(sink.Replies[0].Payload), "SCHEMA_LIFECYCLE_TIMEOUT");
        holder.Dispose();
        using var next = workspace.BeginCatalogTurn();
        await next.EnterAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));
        Assert.HasCount(1, sink.Replies);
    }
    [TestMethod]
    public async Task CreateTable_TimesOutTheWholeLifecycleAndSuppressesLateRefresh()
    {
        var time = new ManualTimeProvider();
        var refreshStarted = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var lateRefresh = new TaskCompletionSource<TableSummary>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var tableGateway = new FakeTableRpcGateway
        {
            ListTablesOverride = _ =>
            {
                refreshStarted.TrySetResult();
                return lateRefresh.Task;
            },
        };
        var sink = new FakeWebReplySink();
        IProductDataRpcGateway? currentGateway = null;
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(tableGateway),
            new FakeDatabasePicker("local://configured"),
            sink,
            () => currentGateway,
            NoDatabaseOpenRoute.Instance,
            schemaLifecycleTimeout: TimeSpan.FromSeconds(5),
            timeProvider: time);
        var transport = new SchemaCaptureTransport();
        await using var client = new JsonRpcClient(transport);
        using var productGateway = new JsonRpcProductDataGateway(client);
        currentGateway = productGateway;
        using var payload = JsonDocument.Parse("""{"displayName":"Orders"}""");

        Task dispatch = controller.DispatchAsync(new RoutedWebRequest(
            "tableAdmin.createRequested",
            "create-timeout",
            payload.RootElement.Clone(),
            string.Empty));
        await refreshStarted.Task;
        time.Advance(TimeSpan.FromSeconds(5));
        await dispatch;

        FakeWebReplySink.Reply[] failures = sink.Replies
            .Where(reply => reply.Type == "operation.failed")
            .ToArray();
        Assert.AreEqual(1, failures.Length);
        Assert.AreEqual("create-timeout", failures[0].RequestId);
        StringAssert.Contains(
            JsonSerializer.Serialize(failures[0].Payload),
            @"""code"":""SCHEMA_LIFECYCLE_TIMEOUT""");
        Assert.IsFalse(sink.Replies.Any(reply =>
            reply.Type == "database.collectionsChanged"));

        lateRefresh.SetResult(new TableSummary(
            ["tbl_late"],
            Array.Empty<string>(),
            new Dictionary<string, string> { ["tbl_late"] = "Orders" }));
        await Task.Yield();
        Assert.AreEqual(1, sink.Replies.Count);
    }

    [TestMethod]
    public async Task DeleteTable_MapsTheNativeDeadlineToOneCorrelatedFailure()
    {
        var time = new ManualTimeProvider();
        var transport = new NoResponseTransport();
        await using var client = new JsonRpcClient(transport);
        using var productGateway = new JsonRpcProductDataGateway(client);
        var sink = new FakeWebReplySink();
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(new FakeTableRpcGateway()),
            new FakeDatabasePicker("local://configured"),
            sink,
            () => productGateway,
            NoDatabaseOpenRoute.Instance,
            schemaLifecycleTimeout: TimeSpan.FromSeconds(5),
            timeProvider: time);
        using var payload = JsonDocument.Parse("""{"collection":"tbl_orders"}""");

        Task dispatch = controller.DispatchAsync(new RoutedWebRequest(
            "tableAdmin.deleteRequested",
            "delete-timeout",
            payload.RootElement.Clone(),
            string.Empty));
        await transport.Written;
        time.Advance(TimeSpan.FromSeconds(5));
        await dispatch;

        FakeWebReplySink.Reply[] failures = sink.Replies
            .Where(reply => reply.Type == "operation.failed")
            .ToArray();
        Assert.AreEqual(1, failures.Length);
        Assert.AreEqual("delete-timeout", failures[0].RequestId);
        StringAssert.Contains(
            JsonSerializer.Serialize(failures[0].Payload),
            @"""code"":""SCHEMA_LIFECYCLE_TIMEOUT""");
        Assert.IsFalse(sink.Replies.Any(reply =>
            reply.Type == "database.collectionsChanged"));
    }

    [TestMethod]
    public async Task CreateTable_MapsWorkspaceSessionCancellationWithoutLateSuccess()
    {
        using var session = new CancellationTokenSource();
        using var nextSession = new CancellationTokenSource();
        CancellationToken activeSessionToken = session.Token;
        var refreshStarted = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var lateRefresh = new TaskCompletionSource<TableSummary>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var tableGateway = new FakeTableRpcGateway
        {
            ListTablesOverride = _ =>
            {
                refreshStarted.TrySetResult();
                return lateRefresh.Task;
            },
        };
        var sink = new FakeWebReplySink();
        IProductDataRpcGateway? currentGateway = null;
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(tableGateway),
            new FakeDatabasePicker("local://configured"),
            sink,
            () => currentGateway,
            NoDatabaseOpenRoute.Instance,
            sessionToken: () => activeSessionToken);
        var transport = new SchemaCaptureTransport();
        await using var client = new JsonRpcClient(transport);
        using var productGateway = new JsonRpcProductDataGateway(client);
        currentGateway = productGateway;
        using var payload = JsonDocument.Parse("""{"displayName":"Orders"}""");

        Task dispatch = controller.DispatchAsync(new RoutedWebRequest(
            "tableAdmin.createRequested",
            "create-cancelled",
            payload.RootElement.Clone(),
            string.Empty));
        await refreshStarted.Task;
        activeSessionToken = nextSession.Token;
        session.Cancel();
        await dispatch;

        Assert.AreEqual(1, sink.Replies.Count);
        FakeWebReplySink.Reply failure = sink.Replies[0];
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual("create-cancelled", failure.RequestId);
        StringAssert.Contains(
            JsonSerializer.Serialize(failure.Payload),
            @"""code"":""SCHEMA_LIFECYCLE_CANCELLED""");

        lateRefresh.SetResult(new TableSummary(
            ["tbl_late"],
            Array.Empty<string>(),
            new Dictionary<string, string> { ["tbl_late"] = "Orders" }));
        await Task.Yield();
        Assert.AreEqual(1, sink.Replies.Count);
    }

    [TestMethod]
    [DataRow("mutation.body.limit", "MESSAGE_TOO_LARGE")]
    [DataRow("mutation.schema_revision_conflict", "PASTE_PREVIEW_FAILED")]
    public Task PastePreview_DistinguishesOversizedMutations(string productCode, string expected)
        => AssertPastePreviewFailureAsync(new RpcRemoteException(-32150, "Product data error",
            JsonSerializer.SerializeToElement(new { kind = "product_data_error", code = productCode })), expected);

    [TestMethod]
    public Task PastePreview_ReportsOversizedEncodedRequest()
        => AssertPastePreviewFailureAsync(new ProductRpcRequestTooLargeException(), "MESSAGE_TOO_LARGE");

    private static async Task AssertPastePreviewFailureAsync(Exception error, string expected)
    {
        var gateway = new FakeTableRpcGateway { NextPreviewPasteException = error };
        var sink = new FakeWebReplySink();
        var controller = new WorkspaceTableRequestController(
            new TableWorkspaceService(gateway), new FakeDatabasePicker(null), sink,
            () => null, NoDatabaseOpenRoute.Instance);
        JsonElement payload = JsonElement.Parse("""
            {
              "collection":"orders","schemaRevision":"schema-1",
              "selection":{"dataRevision":1,"rowKeys":["r1"]},
              "startCell":{"rowKey":"r1","column":"name"},
              "cells":[[{"rowIndex":0,"columnIndex":0,"column":"name","rawValue":"Alice"}]]
            }
            """);

        await controller.DispatchAsync(new RoutedWebRequest(
            "table.previewPasteRequested", "preview-limit", payload, ""));

        Assert.HasCount(1, gateway.PreviewPasteCalls);
        Assert.HasCount(0, gateway.ApplyPasteCalls);
        var failure = sink.Replies.Single();
        Assert.AreEqual("operation.failed", failure.Type);
        Assert.AreEqual("preview-limit", failure.RequestId);
        Assert.AreEqual(expected, JsonSerializer.SerializeToElement(failure.Payload).GetProperty("code").GetString());
    }

    [TestMethod]
    public async Task PastePreview_PreservesRequestIdentityAndLegacyNotificationCompatibility()
    {
        foreach (string? requestId in new string?[] { "preview-1", null })
        {
            var gateway = new FakeTableRpcGateway();
            var sink = new FakeWebReplySink();
            var controller = new WorkspaceTableRequestController(
                new TableWorkspaceService(gateway),
                new FakeDatabasePicker(null), sink, () => null,
                NoDatabaseOpenRoute.Instance);
            using var payload = JsonDocument.Parse(
                """
                {
                  "collection":"orders","schemaRevision":"schema-1",
                  "selection":{
                    "querySnapshot":{"snapshotId":"query-1","digest":"query-digest",
                      "databaseId":"database-1","table":"orders","schemaRevision":"schema-1",
                      "dataRevision":1,"normalizedQuery":{}},
                    "dataRevision":1,"rowKeys":[]
                  },
                  "startCell":{"column":"name"},
                  "cells":[[{"rowIndex":0,"columnIndex":0,"column":"name","rawValue":"Alice"}]]
                }
                """);

            await controller.DispatchAsync(new RoutedWebRequest(
                "table.previewPasteRequested", requestId,
                payload.RootElement.Clone(), string.Empty));

            Assert.HasCount(1, gateway.PreviewPasteCalls);
            Assert.HasCount(1, sink.Replies);
            FakeWebReplySink.Reply reply = sink.Replies[0];
            Assert.AreEqual("table.pastePreviewReady", reply.Type);
            Assert.AreEqual(requestId, reply.RequestId);
            Assert.IsInstanceOfType<PastePlan>(reply.Payload);
            Assert.IsNotNull(reply.Payload);
            Assert.AreEqual("fake-token", ((PastePlan)reply.Payload).Token.Token);
        }
    }

    [TestMethod]
    public async Task PasteApply_PreservesRequestIdentityAndLegacyNotificationCompatibility()
    {
        foreach (string? requestId in new string?[] { "apply-1", null })
        {
            var gateway = new FakeTableRpcGateway();
            var sink = new FakeWebReplySink();
            var controller = new WorkspaceTableRequestController(
                new TableWorkspaceService(gateway),
                new FakeDatabasePicker(null), sink, () => null,
                NoDatabaseOpenRoute.Instance);
            using var payload = JsonDocument.Parse(
                """{"collection":"orders","token":"fake-token","idempotencyKey":"logical-write-1"}""");

            await controller.DispatchAsync(new RoutedWebRequest(
                "table.applyPasteRequested", requestId,
                payload.RootElement.Clone(), string.Empty));

            Assert.HasCount(1, gateway.ApplyPasteCalls);
            Assert.HasCount(1, sink.Replies);
            FakeWebReplySink.Reply reply = sink.Replies[0];
            Assert.AreEqual("table.pasteApplied", reply.Type);
            Assert.AreEqual(requestId, reply.RequestId);
            Assert.IsInstanceOfType<ApplyPasteResult>(reply.Payload);
            Assert.IsNotNull(reply.Payload);
            var result = (ApplyPasteResult)reply.Payload;
            Assert.AreEqual(ApplyOutcomes.Committed, result.Outcome);
            Assert.AreEqual("logical-write-1", result.RequestId);
        }
    }

    [TestMethod]
    public async Task PasteFailure_PreservesRequestIdentityBeforeCallingTheGateway()
    {
        foreach (string requestType in new[] { "table.previewPasteRequested", "table.applyPasteRequested" })
        {
            foreach (string? requestId in new string?[] { "invalid-paste-1", null })
            {
                var gateway = new FakeTableRpcGateway();
                var sink = new FakeWebReplySink();
                var controller = new WorkspaceTableRequestController(
                    new TableWorkspaceService(gateway),
                    new FakeDatabasePicker(null), sink, () => null,
                    NoDatabaseOpenRoute.Instance);
                using var payload = JsonDocument.Parse("{}");

                await controller.DispatchAsync(new RoutedWebRequest(
                    requestType, requestId, payload.RootElement.Clone(), string.Empty));

                Assert.HasCount(1, sink.Replies);
                Assert.AreEqual("operation.failed", sink.Replies[0].Type);
                Assert.AreEqual(requestId, sink.Replies[0].RequestId);
                Assert.HasCount(0, gateway.PreviewPasteCalls);
                Assert.HasCount(0, gateway.ApplyPasteCalls);
            }
        }
    }

    [TestMethod]
    public void HandlesOnlyTheClosedTableCommandUnion()
    {
        foreach (string type in new[]
        {
            "database.openRequested",
            "table.selected",
            "table.updateCellRequested",
            "table.insertRowRequested",
            "table.deleteRowsRequested",
            "table.previewPasteRequested",
            "table.applyPasteRequested",
            "history.queryRequested",
            "history.previewRestoreRequested",
            "history.applyRestoreRequested",
            "tableAdmin.createRequested",
            DocumentLedgerRequest,
            "tableAdmin.duplicateRequested",
            "tableAdmin.verifyCreateRequested",
            "tableAdmin.deleteRequested",
        })
        {
            Assert.IsTrue(WorkspaceTableRequestController.Handles(type), type);
        }
        Assert.IsFalse(WorkspaceTableRequestController.Handles("schema.rawRequested"));
        Assert.IsFalse(WorkspaceTableRequestController.Handles("table.pageRequested"));
        Assert.IsFalse(WorkspaceTableRequestController.Handles("rpc.invoke"));
    }

    internal sealed class SchemaCaptureTransport : IJsonLineTransport
    {
        internal sealed record Call(string Method, JsonElement Parameters);

        private readonly Channel<JsonElement?> _incoming =
            Channel.CreateUnbounded<JsonElement?>();
        private readonly List<Call> _calls = [];
        private readonly object _gate = new();

        public Call[] Calls
        {
            get
            {
                lock (_gate)
                {
                    return _calls.ToArray();
                }
            }
        }

        /// <summary>When set, schema.table.create answers with this product error code.</summary>
        internal string? CreateTableProductError { get; set; }
        internal string? CreateTableReceiptDisplayName { get; set; }
        internal string? CreateTableReceiptOperationId { get; set; }
        internal (string Method, int Code)? Failure { get; set; }

        public Task<JsonElement?> ReadAsync(CancellationToken cancellationToken)
            => _incoming.Reader.ReadAsync(cancellationToken).AsTask();

        public Task WriteAsync(string line, CancellationToken cancellationToken)
        {
            using var request = JsonDocument.Parse(line);
            JsonElement root = request.RootElement;
            string id = root.GetProperty("id").GetString()!;
            string method = root.GetProperty("method").GetString()!;
            JsonElement parameters = root.GetProperty("params").Clone();
            lock (_gate)
            {
                _calls.Add(new Call(method, parameters));
            }
            JsonElement result = method switch
            {
                "schema.table.create" => JsonSerializer.SerializeToElement(new
                {
                    contract = "vibetable.schema.v2",
                    operationId = CreateTableReceiptOperationId ?? parameters.GetProperty("operationId").GetString(),
                    tableId = "tbl_created",
                    displayName = CreateTableReceiptDisplayName ?? parameters.GetProperty("displayName").GetString(),
                    schemaRevision = "schema_0001",
                }),
                "schema.getTable" => JsonSerializer.SerializeToElement(new
                {
                    contract = "vibetable.schema.v2", tableId = parameters.GetProperty("tableId").GetString(),
                    displayName = "Orders", kind = "base", schemaRevision = "schema_1", dataRevision = 0,
                    archivePolicy = new { mode = "none", fieldId = (string?)null, archivedValue = (string?)null },
                    fields = Array.Empty<object>(), capabilities = Array.Empty<object>(),
                }),
                "schema.delete" => JsonSerializer.SerializeToElement(new
                {
                    deleted = true, tableId = parameters.GetProperty("tableId").GetString(),
                }),
                _ => throw new InvalidOperationException(
                    $"Unexpected RPC method: {method}"),
            };
            JsonElement? error = method == "schema.table.create" && CreateTableProductError is { } errorCode
                ? JsonSerializer.SerializeToElement(new
                {
                    code = -32150,
                    message = "Product data error",
                    data = new
                    {
                        kind = "product_data_error",
                        code = errorCode,
                        message = "another table in this workspace already uses this name",
                        path = "displayName",
                        details = new { },
                        retryable = false,
                    },
                })
                : null;
            if (Failure is { } fault && fault.Method == method)
                error = JsonSerializer.SerializeToElement(new { code = fault.Code, message = "authority rejected the operation" });
            JsonElement response = error is null
                ? JsonSerializer.SerializeToElement(new { jsonrpc = "2.0", id, result })
                : JsonSerializer.SerializeToElement(new { jsonrpc = "2.0", id, error });
            _incoming.Writer.TryWrite(response);
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            _incoming.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }
    }

    private sealed class NoResponseTransport : IJsonLineTransport
    {
        private readonly CancellationTokenSource _closed = new();
        private readonly TaskCompletionSource _written = new(
            TaskCreationOptions.RunContinuationsAsynchronously);

        public Task Written => _written.Task;

        public async Task<JsonElement?> ReadAsync(
            CancellationToken cancellationToken)
        {
            try
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, _closed.Token);
            }
            catch (OperationCanceledException) when (_closed.IsCancellationRequested)
            {
                return null;
            }
            return null;
        }

        public Task WriteAsync(string line, CancellationToken cancellationToken)
        {
            _written.TrySetResult();
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync()
        {
            _closed.Cancel();
            _closed.Dispose();
            return ValueTask.CompletedTask;
        }
    }
}
