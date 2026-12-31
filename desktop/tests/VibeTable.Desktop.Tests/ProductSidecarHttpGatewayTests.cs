using System.Net;
using System.Text;
using System.Text.Json;
using VibeTable.Desktop.Services;
using VibeTable.Infrastructure.PocketBase;
using VibeTable.Infrastructure.Rpc;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed partial class ProductSidecarHttpGatewayTests
{
    private const string WorkspaceId =
        "11111111-1111-4111-8111-111111111111";
    private const string ClaimId =
        "22222222-2222-4222-8222-222222222222";
    [TestMethod]
    [DataRow("preset.save", "preset_edit_conflict", "expectedRevision", "Preset changed elsewhere.", false, true)]
    [DataRow("preset.delete", "preset_edit_conflict", "expectedRevision", "Preset changed elsewhere.", false, true)]
    [DataRow("preset.save", "preset_idempotency_conflict", "operationId", "Operation was used for another Preset request.", false, true)]
    [DataRow("preset.delete", "preset_idempotency_conflict", "operationId", "Operation was used for another Preset request.", false, true)]
    [DataRow("preset.save", "preset_unknown", "expectedRevision", "Preset changed elsewhere.", false, false)]
    [DataRow("preset.save", "preset_edit_conflict", "wrongField", "Preset changed elsewhere.", false, false)]
    [DataRow("preset.save", "preset_edit_conflict", "expectedRevision", "Preset changed elsewhere.", true, false)]
    public async Task PresetControllerPreservesOnlyClosedHttpConflicts(
        string method, string code, string field, string message, bool extra, bool accepted)
    {
        JsonElement wire = JsonSerializer.SerializeToElement(new
        {
            scope = "workspace", workspaceId = WorkspaceId, sessionEpoch = 7,
            operationId = ClaimId, sequence = 0,
        });
        JsonElement parameters = JsonDocument.Parse(method == "preset.save"
            ? """{"collection":"orders","name":"Gallery","view":{},"presetId":"view-1","expectedRevision":"stale","operationId":"save-conflict"}"""
            : """{"presetId":"view-1","expectedRevision":"stale","operationId":"delete-conflict"}""").RootElement.Clone();
        var data = new Dictionary<string, object?> { ["kind"] = "insights_error", ["code"] = code, ["field"] = field, ["message"] = message };
        if (extra) data["private"] = "must not cross";
        var handler = new RecordingHandler(request =>
        {
            if (request.Method == HttpMethod.Get)
                return Json(Capabilities(rpcMethods: JsonSerializer.Serialize(new[] { method }),
                    registrations: JsonSerializer.Serialize(new[] { new { method, scope = "workspace" } })));
            using JsonDocument sent = JsonDocument.Parse(request.Content!.ReadAsStream());
            Assert.AreEqual(method, sent.RootElement.GetProperty("method").GetString());
            Assert.IsTrue(JsonElement.DeepEquals(parameters, sent.RootElement.GetProperty("params")));
            return Json(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = "preset-conflict", wire,
                error = new { code = -32080, message = "Insights error", data },
            }));
        });
        using var gateway = Gateway(handler, expectedRegistrations: [new(method, "workspace")]);
        await gateway.GetCapabilitiesAsync(CancellationToken.None);
        var pythonTransport = new CountingQueryTransport();
        await using var pythonClient = new JsonRpcClient(pythonTransport);
        using var pythonGateway = new JsonRpcProductDataGateway(pythonClient);
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink);
        controller.SetGateway(pythonGateway);
        controller.SetProductSidecarForwarder(gateway);
        await controller.DispatchAsync(new RoutedWebRequest(method, "preset-conflict", parameters, string.Empty, Wire: wire));
        Assert.AreEqual(0, pythonTransport.WriteCount);
        Assert.AreEqual(2, handler.SendCount);
        FakeWebReplySink.Reply reply = sink.Replies.Single();
        Assert.AreEqual("preset-conflict", reply.RequestId);
        Assert.AreEqual(accepted ? method : "operation.failed", reply.Type);
        JsonElement payload = JsonSerializer.SerializeToElement(reply.Payload);
        if (accepted)
        {
            JsonElement error = payload.GetProperty("error");
            Assert.AreEqual(code, error.GetProperty("code").GetString());
            Assert.AreEqual(field, error.GetProperty("path").GetString());
            Assert.AreEqual(message, error.GetProperty("message").GetString());
        }
        else
        {
            Assert.IsFalse(payload.GetRawText().Contains(code, StringComparison.Ordinal));
            Assert.IsFalse(payload.GetRawText().Contains("must not cross", StringComparison.Ordinal));
        }
    }
    private static readonly ProductSidecarRegistration[] ProductCatalog =
        [new("query.page", "workspace")];

    [TestMethod]
    public void ProductionHandlerDisablesAmbientNetworkFeatures()
    {
        using HttpClientHandler handler =
            ProductSidecarHttpGateway.CreateProductionHandler();

        Assert.IsFalse(handler.UseProxy);
        Assert.IsFalse(handler.AllowAutoRedirect);
        Assert.IsFalse(handler.UseCookies);
    }

    [TestMethod]
    public async Task HandshakeUsesFixedGenerationAndAcceptsCurrentEmptyCatalog()
    {
        var firstHandler = new RecordingHandler(request =>
        {
            Assert.AreEqual(
                "/api/vibetable/v2/product/capabilities",
                request.RequestUri!.AbsolutePath);
            Assert.AreEqual(
                "generation-one-secret",
                request.Headers.GetValues("X-VibeTable-Session").Single());
            return Json(Capabilities());
        });
        using var gateway = Gateway(
            firstHandler,
            "generation-one-secret",
            expectedRegistrations: []);
        ProductSidecarCapabilities capabilities =
            await gateway.GetCapabilitiesAsync(CancellationToken.None);
        Assert.AreEqual(WorkspaceId, capabilities.WorkspaceId);
        Assert.AreEqual<ulong>(7, capabilities.SessionEpoch);
        Assert.AreEqual(0, capabilities.Registrations.Count);
        await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
            ForwardAsync(gateway));
        Assert.AreEqual(1, firstHandler.SendCount);
    }

    [TestMethod]
    public async Task ForwardIsRejectedUntilHandshakeSucceeds()
    {
        var handler = new RecordingHandler(_ =>
            throw new AssertFailedException("The request must not be sent."));
        using var gateway = Gateway(handler);
        await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
            ForwardAsync(gateway));
        Assert.AreEqual(0, handler.SendCount);
    }

    [TestMethod]
    public async Task HandshakeRequiresExactOrderedRegistrationCatalog()
    {
        ProductSidecarRegistration[] expected =
        [
            new("query.page", "workspace"),
            new("system.info", "global"),
        ];
        var handler = new RecordingHandler(_ => Json(Capabilities(
            rpcMethods: "[\"query.page\",\"system.info\"]",
            registrations:
                    "[{\"method\":\"query.page\",\"scope\":\"workspace\"}," +
                    "{\"method\":\"system.info\",\"scope\":\"global\"}]")));
        using var gateway = Gateway(handler, expectedRegistrations: expected);
        ProductSidecarCapabilities capabilities =
            await gateway.GetCapabilitiesAsync(CancellationToken.None);
        CollectionAssert.AreEqual(
            new[] { "query.page", "system.info" },
            capabilities.RpcMethods.ToArray());
        CollectionAssert.AreEqual(expected, capabilities.Registrations.ToArray());
    }

    [TestMethod]
    public async Task HandshakeRejectsClosedShapeDriftAndCatalogDrift()
    {
        string[] invalidDocuments =
        [
            Capabilities(extra: ",\"unexpected\":true"),
            Capabilities(workspaceId: ClaimId),
            Capabilities(rpcMethods: "[\"query.page\"]"),
            Capabilities(
                rpcMethods: "[\"system.info\",\"query.page\"]",
                registrations:
                    "[{\"method\":\"system.info\",\"scope\":\"global\"}," +
                    "{\"method\":\"query.page\",\"scope\":\"workspace\"}]"),
            Capabilities().Replace(
                "\"contractVersion\":\"2.0\"",
                "\"contractVersion\":\"2.0\",\"contractVersion\":\"2.0\"",
                StringComparison.Ordinal),
        ];
        foreach (string document in invalidDocuments)
        {
            var handler = new RecordingHandler(_ => Json(document));
            using var gateway = Gateway(handler, expectedRegistrations: []);
            await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
                gateway.GetCapabilitiesAsync(CancellationToken.None));
        }
    }

    [TestMethod]
    public async Task FailedHandshakeDoesNotEnableForwarding()
    {
        var handler = new RecordingHandler(_ => Json(Capabilities(
            fenceEpoch: 99)));
        using var gateway = Gateway(handler, expectedRegistrations: []);
        await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
            gateway.GetCapabilitiesAsync(CancellationToken.None));
        await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
            ForwardAsync(gateway));
        Assert.AreEqual(1, handler.SendCount);
    }

    [TestMethod]
    [DataRow('a', 1)]
    [DataRow('\u00e9', 2)]
    public async Task LookupControllerForwardsExactParameterBudgetThroughHttp(char character, int utf8Bytes)
    {
        int available = 1024 * 1024 - "{\"collection\":\"\"}".Length;
        string collection = new(character, available / utf8Bytes);
        collection += new string('a', available % utf8Bytes);
        JsonElement parameters = JsonSerializer.SerializeToElement(new { collection });
        JsonElement wire = JsonSerializer.SerializeToElement(new
        {
            scope = "workspace", workspaceId = WorkspaceId, sessionEpoch = 7,
            operationId = ClaimId, sequence = 0,
        });
        int posts = 0;
        var handler = new RecordingHandler(request =>
        {
            if (request.Method == HttpMethod.Get)
                return Json(Capabilities(
                    rpcMethods: "[\"lookup.list\"]",
                    registrations: "[{\"method\":\"lookup.list\",\"scope\":\"workspace\"}]"));
            posts++;
            Assert.AreEqual(HttpMethod.Post, request.Method);
            Assert.AreEqual("/api/vibetable/v2/product/rpc", request.RequestUri!.AbsolutePath);
            using JsonDocument sent = JsonDocument.Parse(request.Content!.ReadAsStream());
            Assert.AreEqual("lookup.list", sent.RootElement.GetProperty("method").GetString());
            Assert.IsTrue(JsonElement.DeepEquals(parameters, sent.RootElement.GetProperty("params")));
            Assert.IsTrue(JsonElement.DeepEquals(wire, sent.RootElement.GetProperty("wire")));
            return Json(SuccessResponse(
                id: "lookup-budget", wire: wire.GetRawText(),
                result: "{\"collection\":\"tbl_records\",\"definitions\":[],\"lookupRevision\":\"rev\"}"));
        });
        using var gateway = Gateway(handler, expectedRegistrations: [new("lookup.list", "workspace")]);
        await gateway.GetCapabilitiesAsync(CancellationToken.None);
        var pythonTransport = new CountingQueryTransport();
        await using var pythonClient = new JsonRpcClient(pythonTransport);
        using var pythonGateway = new JsonRpcProductDataGateway(pythonClient);
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink);
        controller.SetGateway(pythonGateway);
        controller.SetProductSidecarForwarder(gateway);
        await controller.DispatchAsync(new RoutedWebRequest(
            "lookup.list", "lookup-budget", parameters, string.Empty, Wire: wire));

        Assert.AreEqual(1, posts);
        Assert.AreEqual(0, pythonTransport.WriteCount);
        FakeWebReplySink.Reply reply = sink.Replies.Single();
        Assert.AreEqual("lookup.list", reply.Type);
        Assert.AreEqual("lookup-budget", reply.RequestId);
    }

    [TestMethod]
    public async Task ForwardSendsOneClosedRequestAndReturnsClonedSuccess()
    {
        const string wireJson =
            "{\"scope\":\"workspace\",\"workspaceId\":\"" + WorkspaceId +
            "\",\"sessionEpoch\":7,\"sequence\":0}";
        var handler = ProductHandler(request =>
        {
            Assert.AreEqual(HttpMethod.Post, request.Method);
            Assert.AreEqual(
                "/api/vibetable/v2/product/rpc",
                request.RequestUri!.AbsolutePath);
            Assert.AreEqual(
                "application/json",
                request.Content!.Headers.ContentType!.MediaType);
            using JsonDocument sent = JsonDocument.Parse(
                request.Content.ReadAsStream());
            CollectionAssert.AreEquivalent(
                new[] { "jsonrpc", "id", "method", "wire", "params" },
                sent.RootElement.EnumerateObject()
                    .Select(property => property.Name).ToArray());
            Assert.AreEqual("request-1", sent.RootElement.GetProperty("id").GetString());
            Assert.AreEqual("query.page", sent.RootElement.GetProperty("method").GetString());
            return Json(SuccessResponse(
                wire: wireJson,
                result: "{\"rows\":[{\"id\":\"row-1\"}]}"));
        });
        using var gateway = await ReadyGatewayAsync(handler);
        using JsonDocument wire = JsonDocument.Parse(wireJson);
        using JsonDocument parameters = JsonDocument.Parse("{\"limit\":50}");
        ProductSidecarForwardResult outcome = await gateway.ForwardAsync(
            "request-1",
            "query.page",
            wire.RootElement,
            parameters.RootElement,
            CancellationToken.None);
        ProductSidecarSuccess success = (ProductSidecarSuccess)outcome;
        Assert.AreEqual(
            "row-1",
            success.Result.GetProperty("rows")[0].GetProperty("id").GetString());
        Assert.AreEqual(2, handler.SendCount);
    }

    [TestMethod]
    [DataRow("settings.calendar.invalid")]
    [DataRow("settings.calendar.revision_conflict")]
    [DataRow("settings.calendar.corrupt")]
    [DataRow("metadata.idempotency_conflict")]
    [DataRow("metadata.storage.failed")]
    [DataRow("metadata.request.invalid")]
    public async Task WorkCalendarDomainErrorSurvivesHttpAndRendererProjection(string code)
    {
        JsonElement wire = JsonSerializer.SerializeToElement(new
        {
            scope = "workspace", workspaceId = WorkspaceId, sessionEpoch = 7,
            operationId = ClaimId, sequence = 0,
        });
        var handler = new RecordingHandler(request =>
        {
            if (request.Method == HttpMethod.Get)
                return Json(Capabilities(
                    rpcMethods: "[\"settings.commitWorkCalendar\"]",
                    registrations: "[{\"method\":\"settings.commitWorkCalendar\",\"scope\":\"workspace\"}]"));
            return Json(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = "calendar-error", wire,
                error = new { code = -32150, message = "Product data error", data = new
                {
                    kind = "product_data_error", message = "Calendar rejected", code,
                    path = "expectedRevision", details = new { }, retryable = false,
                } },
            }));
        });
        using var gateway = Gateway(handler, expectedRegistrations: [new("settings.commitWorkCalendar", "workspace")]);
        await gateway.GetCapabilitiesAsync(CancellationToken.None);
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink);
        controller.SetProductSidecarForwarder(gateway);
        JsonElement parameters = JsonSerializer.SerializeToElement(new
        {
            overrides = Array.Empty<object>(), expectedRevision = "", idempotencyKey = "calendar-key",
        });
        await controller.DispatchAsync(new RoutedWebRequest(
            "settings.commitWorkCalendar", "calendar-error", parameters, string.Empty, Wire: wire));
        var reply = sink.Replies.Single();
        Assert.AreEqual("settings.commitWorkCalendar", reply.Type, JsonSerializer.Serialize(reply.Payload));
        JsonElement result = JsonSerializer.SerializeToElement(reply.Payload);
        Assert.AreEqual(code, result.GetProperty("error").GetProperty("code").GetString());
        Assert.AreEqual("expectedRevision", result.GetProperty("error").GetProperty("path").GetString());
    }

    [TestMethod]
    public async Task ForwardParsesStandardAndTypedProductErrors()
    {
        Queue<HttpResponseMessage> responses = new(
        [
            Json(ProductCapabilities()),
            Json(
                ErrorWithCode("-32600", "bad-1", "Invalid Request"),
                HttpStatusCode.BadRequest),
            Json(
                """
                {"jsonrpc":"2.0","id":"typed-1","wire":{},
                 "error":{"code":-32150,"message":"Product data error",
                  "data":{"kind":"product_data_error","message":"bad field",
                   "code":"schema.field.invalid","path":"fields[0]",
                   "details":{"precision":8},"retryable":false}}}
                """),
        ]);
        var handler = new RecordingHandler(_ => responses.Dequeue());
        using var gateway = await ReadyGatewayAsync(handler);
        var standard = (ProductSidecarFailure)await ForwardAsync(gateway, "bad-1");
        var typed = (ProductSidecarFailure)await ForwardAsync(gateway, "typed-1");

        Assert.AreEqual(-32600, standard.Error.Code);
        Assert.IsNull(standard.Error.Data);
        Assert.AreEqual(
            "schema.field.invalid",
            typed.Error.Data!.Value.GetProperty("code").GetString());
    }

    [TestMethod]
    [DataRow("table.previewPaste", "paste_token_unknown", "paste token not found", "none")]
    [DataRow("table.applyPaste", "mutation.edit_conflict", "PocketBase rejected the mutation", "object")]
    [DataRow("table.applyPaste", "mutation.edit_conflict", "PocketBase rejected the mutation", "null")]
    [DataRow("table.previewPaste", "schema_mismatch", "schema changed since the grid was rendered", "empty-revision")]
    public async Task PasteErrorsPreserveThePublicDetailMessage(
        string method, string code, string message, string shape)
    {
        var data = new Dictionary<string, object?>
        {
            ["kind"] = "paste_error", ["code"] = code, ["message"] = message,
        };
        if (shape == "object")
            data["details"] = new { conflictingRows = 1 };
        if (shape == "null")
            data["details"] = null;
        if (shape == "empty-revision")
        {
            data["currentSchemaRevision"] = "schema-2";
            data["expectedSchemaRevision"] = "";
        }
        var responses = new Queue<HttpResponseMessage>([
            Json(Capabilities(rpcMethods: JsonSerializer.Serialize(new[] { method }),
                registrations: JsonSerializer.Serialize(new[] { new { method, scope = "workspace" } }))),
            Json(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = "paste-1", wire = new { },
                error = new
                {
                    code = -32040, message = "Paste error",
                    data,
                },
            })),
        ]);
        using var gateway = Gateway(new RecordingHandler(_ => responses.Dequeue()),
            expectedRegistrations: [new(method, "workspace")]);
        await gateway.GetCapabilitiesAsync(CancellationToken.None);
        JsonElement empty = JsonSerializer.SerializeToElement(new { });

        var failure = (ProductSidecarFailure)await gateway.ForwardAsync(
            "paste-1", method, empty, empty, CancellationToken.None);

        Assert.AreEqual(-32040, failure.Error.Code);
        Assert.AreEqual(message, failure.Error.Message);
        Assert.AreEqual(code, failure.Error.Data!.Value.GetProperty("code").GetString());
    }

    [TestMethod]
    [DataRow("query.page", "paste_error", "paste_token_unknown", "paste token not found", "none")]
    [DataRow("table.applyPaste", "other_error", "paste_token_unknown", "paste token not found", "none")]
    [DataRow("table.applyPaste", "paste_error", "paste_token_unknown", "", "none")]
    [DataRow("table.applyPaste", "paste_error", "unsafe code", "paste token not found", "none")]
    [DataRow("table.applyPaste", "paste_error", "paste_token_unknown", "paste token not found", "string-details")]
    [DataRow("table.previewPaste", "paste_error", "schema_mismatch", "schema changed", "number-revision")]
    public async Task PasteErrorsRejectWrongMethodOrMalformedData(
        string method, string kind, string code, string message, string shape)
    {
        var data = new Dictionary<string, object?>
        {
            ["kind"] = kind, ["code"] = code, ["message"] = message,
        };
        if (shape == "string-details") data["details"] = "invalid";
        if (shape == "number-revision") data["expectedSchemaRevision"] = 42;
        var responses = new Queue<HttpResponseMessage>([
            Json(Capabilities(rpcMethods: JsonSerializer.Serialize(new[] { method }),
                registrations: JsonSerializer.Serialize(new[] { new { method, scope = "workspace" } }))),
            Json(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = "paste-1", wire = new { },
                error = new { code = -32040, message = "Paste error", data },
            })),
        ]);
        using var gateway = Gateway(new RecordingHandler(_ => responses.Dequeue()),
            expectedRegistrations: [new(method, "workspace")]);
        await gateway.GetCapabilitiesAsync(CancellationToken.None);
        JsonElement empty = JsonSerializer.SerializeToElement(new { });

        await Assert.ThrowsExactlyAsync<InvalidOperationException>(() => gateway.ForwardAsync(
            "paste-1", method, empty, empty, CancellationToken.None));
    }

    [TestMethod]
    public async Task ForwardRejectsInvalidInputBeforeSending()
    {
        var handler = ProductHandler(_ => Json(SuccessResponse()));
        using var gateway = await ReadyGatewayAsync(handler);
        using JsonDocument scalar = JsonDocument.Parse("42");
        using JsonDocument empty = JsonDocument.Parse("{}");

        Func<Task>[] invalidRequests =
        [
            () => gateway.ForwardAsync(
                "", "query.page", empty.RootElement, empty.RootElement,
                CancellationToken.None),
            () => gateway.ForwardAsync(
                "request-1", "", empty.RootElement, empty.RootElement,
                CancellationToken.None),
            () => gateway.ForwardAsync(
                "request-1", "query.page", scalar.RootElement,
                empty.RootElement, CancellationToken.None),
            () => gateway.ForwardAsync(
                "request-1", "query.page", empty.RootElement,
                scalar.RootElement, CancellationToken.None),
        ];
        foreach (Func<Task> invalid in invalidRequests)
            await Assert.ThrowsExactlyAsync<ArgumentException>(invalid);

        Assert.AreEqual(1, handler.SendCount);
    }

    [TestMethod]
    public async Task ForwardRejectsNonClosedOrMismatchedResponses()
    {
        string[] invalidResponses =
        [
            SuccessResponse()[..^1] + ",\"extra\":1}",
            "{\"jsonrpc\":\"2.0\",\"jsonrpc\":\"2.0\",\"id\":\"request-1\",\"wire\":{},\"result\":{}}",
            SuccessResponse()[..^1] + ",\"error\":{\"code\":-32603,\"message\":\"Internal error\"}}",
            SuccessResponse(id: "other"),
            SuccessResponse(wire: "{\"scope\":\"global\"}"),
            TypedErrorWithCode("pocketbase.failed"),
            TypedErrorWithCode("schema.field.invalid\n"),
            ErrorWithCode("\"-32603\""),
            ErrorWithCode("null"),
            ErrorWithCode("{}"),
            ErrorWithCode("-32603.5"),
            ErrorWithCode("2147483648"),
        ];

        foreach (string invalid in invalidResponses)
        {
            var handler = ProductHandler(_ => Json(invalid));
            using var gateway = await ReadyGatewayAsync(handler);
            await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
                ForwardAsync(gateway));
        }
    }

    [TestMethod]
    public async Task LegalHistoryParamsOverOneMiBReachTheProductPeer()
    {
        byte[]? body = null;
        var handler = new RecordingHandler(request =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith("/capabilities"))
            {
                return Json(Capabilities(
                    rpcMethods: "[\"history.read\"]",
                    registrations: "[{\"method\":\"history.read\",\"scope\":\"workspace\"}]"));
            }
            body = request.Content!.ReadAsByteArrayAsync().GetAwaiter().GetResult();
            return Json(SuccessResponse());
        });
        using var gateway = Gateway(handler, expectedRegistrations: [new("history.read", "workspace")]);
        await gateway.GetCapabilitiesAsync(CancellationToken.None);
        using JsonDocument empty = JsonDocument.Parse("{}");
        using JsonDocument parameters = JsonDocument.Parse(
            JsonSerializer.Serialize(new
            {
                collection = "orders", itemId = "row-1", limit = 20, offset = 0, scope = "row",
                search = new string('x', 1024 * 1024 - 128), actions = Array.Empty<string>(),
            }));

        await gateway.ForwardAsync(
            "request-1", "history.read", empty.RootElement,
            parameters.RootElement, CancellationToken.None);

        Assert.IsNotNull(body);
        Assert.IsGreaterThan(1024 * 1024, body.Length);
        Assert.AreEqual(2, handler.SendCount);
    }

    [TestMethod]
    public async Task RequestOverFourMiBIsRejectedWithoutPost()
    {
        var handler = ProductHandler(_ =>
            throw new AssertFailedException("Oversize request was sent."));
        using var gateway = await ReadyGatewayAsync(handler);
        using JsonDocument empty = JsonDocument.Parse("{}");
        using JsonDocument parameters = JsonDocument.Parse(
            JsonSerializer.Serialize(new { value = new string('x', 4 * 1024 * 1024) }));

        await Assert.ThrowsExactlyAsync<ProductRpcRequestTooLargeException>(() =>
            gateway.ForwardAsync(
                "request-1", "query.page", empty.RootElement,
                parameters.RootElement, CancellationToken.None));

        Assert.AreEqual(1, handler.SendCount);
    }

    [TestMethod]
    [DataRow('x', 1)]
    [DataRow('\u00e9', 2)]
    public async Task OneMiBSemanticParamsLeaveRoomForEnvelopeAndEscaping(char character, int bytesPerCharacter)
    {
        byte[]? body = null;
        var handler = ProductHandler(request =>
        {
            body = request.Content!.ReadAsByteArrayAsync().GetAwaiter().GetResult();
            return Json(SuccessResponse());
        });
        using var gateway = await ReadyGatewayAsync(handler);
        using JsonDocument empty = JsonDocument.Parse("{}");
        int available = 1024 * 1024 - "{\"collection\":\"\"}".Length;
        string collection = new string(character, available / bytesPerCharacter)
            + new string('x', available % bytesPerCharacter);
        JsonElement parameters = JsonSerializer.SerializeToElement(new { collection });

        await gateway.ForwardAsync("request-1", "query.page", empty.RootElement,
            parameters, CancellationToken.None);

        Assert.IsNotNull(body);
        Assert.IsGreaterThan(1024 * 1024, body.Length);
        Assert.IsLessThanOrEqualTo(4 * 1024 * 1024, body.Length);
        using JsonDocument envelope = JsonDocument.Parse(body);
        Assert.AreEqual(collection, envelope.RootElement.GetProperty("params").GetProperty("collection").GetString());
        Assert.AreEqual(2, handler.SendCount);
    }

    [TestMethod]
    public async Task ResponseContentLengthOverFourMiBIsRejectedBeforeRead()
    {
        int readCount = 0;
        var guarded = new CallbackReadStream((_, _) =>
        {
            readCount++;
            throw new AssertFailedException("Oversize body was read.");
        });
        var oversized = new StreamContent(guarded);
        oversized.Headers.ContentLength = 4 * 1024 * 1024 + 1;
        Queue<HttpResponseMessage> responses = new(
        [
            Json(ProductCapabilities()),
            new HttpResponseMessage(HttpStatusCode.OK) { Content = oversized },
        ]);
        var handler = new RecordingHandler(_ => responses.Dequeue());
        using var gateway = await ReadyGatewayAsync(handler);
        await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
            ForwardAsync(gateway));

        Assert.AreEqual(0, readCount);
    }

    [TestMethod]
    public async Task UnknownLengthResponseStopsAtFourMiBBoundary()
    {
        int remaining = 5 * 1024 * 1024;
        int served = 0;
        var oversized = new CallbackReadStream((buffer, _) =>
        {
            int count = Math.Min(buffer.Length, remaining);
            buffer.Span[..count].Clear();
            served += count;
            remaining -= count;
            return ValueTask.FromResult(count);
        });
        Queue<HttpResponseMessage> responses = new(
        [
            Json(ProductCapabilities()),
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StreamContent(oversized),
            },
        ]);
        using var gateway = await ReadyGatewayAsync(
            new RecordingHandler(_ => responses.Dequeue()));
        await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
            ForwardAsync(gateway));

        Assert.IsLessThanOrEqualTo(4 * 1024 * 1024 + 16 * 1024, served);
    }

    [TestMethod]
    public async Task UnsafeHttpStatusesNeverExposeBodyOrCredential()
    {
        HttpStatusCode[] statuses =
        [
            HttpStatusCode.Unauthorized,
            HttpStatusCode.Forbidden,
            HttpStatusCode.Redirect,
            HttpStatusCode.InternalServerError,
        ];
        foreach (HttpStatusCode status in statuses)
        {
            var handler = ProductHandler(_ => Json(
                "response-body-marker",
                status));
            using var gateway = await ReadyGatewayAsync(
                handler, "credential-marker");
            BackendUnavailableException error =
                await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() =>
                    ForwardAsync(gateway));

            Assert.IsFalse(error.Message.Contains("response-body-marker"));
            Assert.IsFalse(error.Message.Contains("credential-marker"));
        }
    }

    [TestMethod]
    public async Task CapabilityStatusFailureDoesNotReadOrExposeBody()
    {
        int reads = 0;
        var body = new CallbackReadStream((_, _) =>
        {
            reads++;
            throw new IOException("capability-body-marker");
        });
        var handler = new RecordingHandler(_ => new HttpResponseMessage(
            HttpStatusCode.InternalServerError)
        {
            Content = new StreamContent(body),
        });
        using var gateway = Gateway(handler);

        BackendUnavailableException error =
            await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() =>
                gateway.GetCapabilitiesAsync(CancellationToken.None));

        Assert.AreEqual(0, reads);
        Assert.IsFalse(error.Message.Contains("capability-body-marker"));
    }

    [TestMethod]
    public async Task CallerCancellationPropagatesDuringSendAndRead()
    {
        var sendHandler = new RecordingHandler(async (request, token) =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith("/capabilities"))
                return Json(ProductCapabilities());
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
            throw new AssertFailedException("Canceled send resumed.");
        });
        using var sendGateway = await ReadyGatewayAsync(
            sendHandler, timeout: TimeSpan.FromSeconds(2));
        using var sendCancellation = new CancellationTokenSource(
            TimeSpan.FromMilliseconds(20));

        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            ForwardAsync(sendGateway, "send-cancel", sendCancellation.Token));

        var blocking = new CallbackReadStream(async (_, token) =>
        {
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
            return 0;
        });
        Queue<HttpResponseMessage> responses = new(
        [
            Json(ProductCapabilities()),
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StreamContent(blocking),
            },
        ]);
        var readHandler = new RecordingHandler(_ => responses.Dequeue());
        using var readGateway = await ReadyGatewayAsync(
            readHandler, timeout: TimeSpan.FromSeconds(2));
        using var readCancellation = new CancellationTokenSource(
            TimeSpan.FromMilliseconds(20));

        await Assert.ThrowsAsync<OperationCanceledException>(() =>
            ForwardAsync(readGateway, "read-cancel", readCancellation.Token));
    }

    [TestMethod]
    public async Task DeadlineAndNetworkFailuresUseFixedSafeExceptions()
    {
        var timeoutHandler = new RecordingHandler(async (request, token) =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith("/capabilities"))
                return Json(ProductCapabilities());
            await Task.Delay(Timeout.InfiniteTimeSpan, token);
            throw new AssertFailedException("Deadline did not cancel send.");
        });
        using var timeoutGateway = await ReadyGatewayAsync(
            timeoutHandler,
            timeout: TimeSpan.FromMilliseconds(20));
        await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() =>
            ForwardAsync(timeoutGateway, "deadline"));

        var networkHandler = ProductHandler(_ =>
            throw new HttpRequestException("network-path-marker"));
        using var networkGateway = await ReadyGatewayAsync(networkHandler);
        BackendUnavailableException error =
            await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() =>
                ForwardAsync(networkGateway, "network"));
        Assert.IsFalse(error.Message.Contains("network-path-marker"));

        var brokenStream = new CallbackReadStream((_, _) =>
            throw new IOException("response-path-marker"));
        Queue<HttpResponseMessage> responses = new(
        [
            Json(ProductCapabilities()),
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StreamContent(brokenStream),
            },
        ]);
        using var streamGateway = await ReadyGatewayAsync(
            new RecordingHandler(_ => responses.Dequeue()));
        BackendUnavailableException streamError =
            await Assert.ThrowsExactlyAsync<BackendUnavailableException>(() =>
                ForwardAsync(streamGateway, "stream"));
        Assert.IsFalse(streamError.Message.Contains("response-path-marker"));
    }

    [TestMethod]
    public async Task LatestHandshakeAttemptAloneControlsReadiness()
    {
        await VerifyInterleavingAsync(olderSucceeds: true);
        await VerifyInterleavingAsync(olderSucceeds: false);

        static async Task VerifyInterleavingAsync(bool olderSucceeds)
        {
            var firstResponse = new TaskCompletionSource<HttpResponseMessage>(
                TaskCreationOptions.RunContinuationsAsynchronously);
            var firstStarted = new TaskCompletionSource(
                TaskCreationOptions.RunContinuationsAsynchronously);
            int capabilityCalls = 0;
            var handler = new RecordingHandler(async (request, _) =>
            {
                if (request.RequestUri!.AbsolutePath.EndsWith("/rpc"))
                    return Json(SuccessResponse(id: "probe"));
                if (Interlocked.Increment(ref capabilityCalls) == 1)
                {
                    firstStarted.TrySetResult();
                    return await firstResponse.Task;
                }
                return Json(olderSucceeds
                    ? ProductCapabilities(fenceEpoch: 99)
                    : ProductCapabilities());
            });
            using var gateway = Gateway(handler);
            Task<ProductSidecarCapabilities> older =
                gateway.GetCapabilitiesAsync(CancellationToken.None);
            await firstStarted.Task.WaitAsync(TimeSpan.FromSeconds(2));
            Task<ProductSidecarCapabilities> newer =
                gateway.GetCapabilitiesAsync(CancellationToken.None);

            if (olderSucceeds)
            {
                await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
                    newer.WaitAsync(TimeSpan.FromSeconds(2)));
                firstResponse.SetResult(Json(ProductCapabilities()));
                await older.WaitAsync(TimeSpan.FromSeconds(2));
                await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
                    ForwardAsync(gateway, "probe"));
                return;
            }

            await newer.WaitAsync(TimeSpan.FromSeconds(2));
            firstResponse.SetResult(Json(ProductCapabilities(fenceEpoch: 99)));
            await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
                older.WaitAsync(TimeSpan.FromSeconds(2)));
            ProductSidecarForwardResult outcome = await ForwardAsync(gateway, "probe");
            Assert.IsInstanceOfType<ProductSidecarSuccess>(outcome);
        }
    }

    [TestMethod]
    public async Task DisposeCannotBeOverwrittenByLateHandshakeSuccess()
    {
        var response = new TaskCompletionSource<HttpResponseMessage>();
        var started = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var handler = new RecordingHandler((_, _) =>
        {
            started.TrySetResult();
            return response.Task;
        });
        var gateway = Gateway(handler);
        Task<ProductSidecarCapabilities> handshake =
            gateway.GetCapabilitiesAsync(CancellationToken.None);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(2));

        gateway.Dispose();
        response.SetResult(Json(ProductCapabilities()));

        await Assert.ThrowsExactlyAsync<ObjectDisposedException>(() =>
            handshake.WaitAsync(TimeSpan.FromSeconds(2)));
        await Assert.ThrowsExactlyAsync<ObjectDisposedException>(() =>
            ForwardAsync(gateway, "probe"));
    }

    [TestMethod]
    public async Task DisposeWinsWhenSentRpcCompletesSuccessfullyLater()
    {
        var response = new TaskCompletionSource<HttpResponseMessage>();
        var started = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var handler = new RecordingHandler((request, _) =>
        {
            if (request.RequestUri!.AbsolutePath.EndsWith("/capabilities"))
                return Task.FromResult(Json(ProductCapabilities()));
            started.TrySetResult();
            return response.Task;
        });
        var gateway = await ReadyGatewayAsync(handler);
        Task<ProductSidecarForwardResult> forward = ForwardAsync(gateway, "late");
        await started.Task.WaitAsync(TimeSpan.FromSeconds(2));

        gateway.Dispose();
        response.SetResult(Json(SuccessResponse(id: "late")));

        await Assert.ThrowsExactlyAsync<ObjectDisposedException>(() =>
            forward.WaitAsync(TimeSpan.FromSeconds(2)));
    }

    [TestMethod]
    public async Task DisposeAndGenerationSnapshotsPreventCredentialReuse()
    {
        async Task ExerciseGeneration(string secret)
        {
            var handler = ProductHandler(request =>
            {
                Assert.AreEqual(
                    secret,
                    request.Headers.GetValues("X-VibeTable-Session").Single());
                return Json(SuccessResponse());
            });
            var gateway = await ReadyGatewayAsync(handler, secret);
            await ForwardAsync(gateway);
            gateway.Dispose();
            await Assert.ThrowsExactlyAsync<ObjectDisposedException>(() =>
                ForwardAsync(gateway));
        }

        await ExerciseGeneration("old-generation-secret");
        await ExerciseGeneration("new-generation-secret");
    }

    [TestMethod]
    public void ConstructorRejectsNonLoopbackOrInvalidGenerationIdentity()
    {
        var remote = Context("secret", new Uri("http://example.com:8090/"));

        Assert.ThrowsExactly<ArgumentException>(() =>
            new ProductSidecarHttpGateway(remote, Identity(), []));
        Assert.ThrowsExactly<ArgumentException>(() =>
            new ProductSidecarHttpGateway(
                Context("secret"),
                Identity(
                    workspaceId:
                        "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"),
                []));
        Assert.ThrowsExactly<ArgumentException>(() =>
            new ProductSidecarHttpGateway(
                Context("secret"),
                Identity(sessionEpoch: 0),
                []));
        var registration = new ProductSidecarRegistration(
            "query.page", "workspace");
        Assert.ThrowsExactly<ArgumentException>(() =>
            new ProductSidecarHttpGateway(
                Context("secret"), Identity(), [registration, registration]));
        Assert.ThrowsExactly<ArgumentException>(() =>
            new ProductSidecarHttpGateway(
                Context("secret"), Identity(), [new("query.page", "process")]));
    }

    [TestMethod]
    [DataRow("interface.commit", "surface.edit_conflict", true)]
    [DataRow("interface.commit", "surface.unknown_conflict", false)]
    [DataRow("query.page", "surface.edit_conflict", false)]
    public async Task EditingAnInterfaceReturnsOnlyRecognizedSurfaceConflicts(string method, string code, bool accepted)
    {
        var handler = new RecordingHandler(request => request.Method == HttpMethod.Get
            ? Json(Capabilities(rpcMethods: JsonSerializer.Serialize(new[] { method }),
                registrations: JsonSerializer.Serialize(new[] { new { method, scope = "workspace" } })))
            : Json(JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0", id = "commit", wire = new { },
                error = new { code = -32170, message = "Surface error",
                    data = new { kind = "surface_error", message = "Reload the current revision.", code, path = "expectedRevision" } },
            })));
        using var gateway = Gateway(handler, expectedRegistrations: [new(method, "workspace")]);
        await gateway.GetCapabilitiesAsync(CancellationToken.None);
        var wire = JsonSerializer.SerializeToElement(new { });
        var parameters = JsonSerializer.SerializeToElement(new { expectedRevision = "old" });
        Task<ProductSidecarForwardResult> request = gateway.ForwardAsync("commit", method, wire, parameters, CancellationToken.None);
        if (accepted)
        {
            var result = (ProductSidecarFailure)await request;
            var info = result.Error.Data!.Value;
            Assert.AreEqual("surface.edit_conflict", info.GetProperty("code").GetString());
            Assert.AreEqual("expectedRevision", info.GetProperty("path").GetString());
        }
        else
        {
            await Assert.ThrowsExactlyAsync<InvalidOperationException>(() => request);
        }
    }

    [TestMethod]
    public async Task ContentErrorsKeepTheirClosedMethodAndCodeContract()
    {
        foreach (var sample in new[]
        {
            (Method: "contentProfile.load", Code: "content_profile.not_found", Accepted: true),
            (Method: "contentProfile.load", Code: "content_model.idempotency_conflict", Accepted: true),
            (Method: "contentProfile.load", Code: "content_model.future_error", Accepted: false),
            (Method: "contentProfile.load", Code: "schema.invalid", Accepted: false),
            (Method: "materialGroup.listByDocument", Code: "content_model.storage_invalid", Accepted: true),
            (Method: "materialGroup.commit", Code: "content_model.edit_conflict", Accepted: true),
            (Method: "materialGroup.delete", Code: "content_model.not_found", Accepted: true),
            (Method: "materialGroup.delete", Code: "record_document_link.not_found", Accepted: false),
            (Method: "materialGroup.commit", Code: "content_model.future_error", Accepted: false),
            (Method: "query.page", Code: "content_profile.not_found", Accepted: false),
        })
        {
            string methods = JsonSerializer.Serialize(new[] { sample.Method });
            string registrations = JsonSerializer.Serialize(new[] { new { method = sample.Method, scope = "workspace" } });
            var replies = new Queue<HttpResponseMessage>([
                Json(Capabilities(rpcMethods: methods, registrations: registrations)),
                Json(JsonSerializer.Serialize(new
                {
                    jsonrpc = "2.0", id = "content", wire = new { },
                    error = new
                    {
                        code = -32180, message = "Content model error",
                        data = new { kind = "content_model_error", code = sample.Code, message = "Content metadata rejected.", path = "" },
                    },
                })),
            ]);
            using var gateway = Gateway(new RecordingHandler(_ => replies.Dequeue()),
                expectedRegistrations: [new(sample.Method, "workspace")]);
            await gateway.GetCapabilitiesAsync(CancellationToken.None);
            JsonElement empty = JsonSerializer.SerializeToElement(new { });
            if (sample.Accepted)
            {
                var result = (ProductSidecarFailure)await gateway.ForwardAsync("content", sample.Method, empty, empty, CancellationToken.None);
                Assert.AreEqual(-32180, result.Error.Code);
                Assert.AreEqual(sample.Code, result.Error.Data!.Value.GetProperty("code").GetString());
                Assert.AreEqual("", result.Error.Data.Value.GetProperty("path").GetString());
            }
            else
            {
                await Assert.ThrowsExactlyAsync<InvalidOperationException>(() => gateway.ForwardAsync("content", sample.Method, empty, empty, CancellationToken.None));
            }
        }
    }

    [TestMethod]
    [DataRow("version.save", "version_edit_conflict", false)]
    [DataRow("version.compare", "version_not_found", false)]
    [DataRow("version.compare", "version_unknown", true)]
    [DataRow("query.page", "version_not_found", true)]
    public async Task NamedRevisionErrorsKeepTheirClosedCodeThroughRealController(
        string method, string code, bool rejected)
    {
        JsonElement wire = JsonSerializer.SerializeToElement(new {
            scope = "workspace", workspaceId = WorkspaceId, sessionEpoch = 7,
            operationId = ClaimId, sequence = 0,
        });
        var handler = new RecordingHandler(request => {
            if (request.Method == HttpMethod.Get)
                return Json(Capabilities(rpcMethods: JsonSerializer.Serialize(new[] { method }),
                    registrations: JsonSerializer.Serialize(new[] { new { method, scope = "workspace" } })));
            return Json(JsonSerializer.Serialize(new {
                jsonrpc = "2.0", id = "named-error", wire,
                error = new { code = -32080, message = "Insights error",
                    data = new { kind = "insights_error", code, message = "Named revision changed." } },
            }));
        });
        using var gateway = Gateway(handler, expectedRegistrations: [new(method, "workspace")]);
        await gateway.GetCapabilitiesAsync(CancellationToken.None);
        var parameters = JsonSerializer.SerializeToElement(new {
            collection = "records", itemId = "record-1", versionId = "version-1",
            expectedRevision = "stale", operationId = "named-save", values = new { },
        });
        if (rejected)
        {
            await Assert.ThrowsExactlyAsync<InvalidOperationException>(() =>
                gateway.ForwardAsync("named-error", method, wire, parameters, CancellationToken.None));
            return;
        }
        var pythonTransport = new CountingQueryTransport();
        await using var pythonClient = new JsonRpcClient(pythonTransport);
        using var pythonGateway = new JsonRpcProductDataGateway(pythonClient);
        var sink = new FakeWebReplySink();
        var controller = new ProductDataRequestController(sink);
        controller.SetGateway(pythonGateway);
        controller.SetProductSidecarForwarder(gateway);
        await controller.DispatchAsync(new RoutedWebRequest(method, "named-error", parameters,
            string.Empty, Wire: wire));
        Assert.AreEqual(0, pythonTransport.WriteCount);
        FakeWebReplySink.Reply reply = sink.Replies.Single();
        Assert.AreEqual(method, reply.Type);
        JsonElement payload = Assert.IsInstanceOfType<JsonElement>(reply.Payload);
        Assert.AreEqual(code, payload.GetProperty("error").GetProperty("code").GetString());
    }

    private static ProductSidecarHttpGateway Gateway(
        HttpMessageHandler handler,
        string secret = "private-secret",
        TimeSpan? timeout = null,
        IReadOnlyCollection<ProductSidecarRegistration>? expectedRegistrations = null)
        => new(
            Context(secret),
            Identity(),
            expectedRegistrations ?? ProductCatalog,
            handler,
            timeout);

    private static async Task<ProductSidecarForwardResult> ForwardAsync(
        ProductSidecarHttpGateway gateway,
        string requestId = "request-1",
        CancellationToken cancellationToken = default)
    {
        using JsonDocument empty = JsonDocument.Parse("{}");
        return await gateway.ForwardAsync(
            requestId, "query.page", empty.RootElement,
            empty.RootElement, cancellationToken).WaitAsync(TimeSpan.FromSeconds(2));
    }

    private static async Task<ProductSidecarHttpGateway> ReadyGatewayAsync(
        HttpMessageHandler handler,
        string secret = "private-secret",
        TimeSpan? timeout = null)
    {
        ProductSidecarHttpGateway gateway = Gateway(handler, secret, timeout);
        await gateway.GetCapabilitiesAsync(CancellationToken.None);
        return gateway;
    }

    private static ProductSidecarIdentity Identity(
        string workspaceId = WorkspaceId,
        ulong sessionEpoch = 7,
        ulong fenceEpoch = 3,
        string claimId = ClaimId)
        => new(workspaceId, sessionEpoch, fenceEpoch, claimId);

    private static PocketBaseAdminContext Context(
        string secret,
        Uri? origin = null)
    {
        origin ??= new Uri("http://127.0.0.1:8090/");
        return new PocketBaseAdminContext(
            new Uri(origin, "_/"),
            origin,
            "X-VibeTable-Session",
            secret);
    }

    private static string Capabilities(
        string workspaceId = WorkspaceId,
        ulong sessionEpoch = 7,
        ulong fenceEpoch = 3,
        string claimId = ClaimId,
        string rpcMethods = "[]",
        string registrations = "[]",
        string extra = "")
        => $$"""
        {
          "contractVersion":"2.0",
          "workspaceId":"{{workspaceId}}",
          "sessionEpoch":{{sessionEpoch}},
          "fenceEpoch":{{fenceEpoch}},
          "claimId":"{{claimId}}",
          "rpcMethods":{{rpcMethods}},
          "registrations":{{registrations}}{{extra}}
        }
        """;

    private static string ProductCapabilities(ulong fenceEpoch = 3) => Capabilities(
        fenceEpoch: fenceEpoch,
        rpcMethods: "[\"query.page\"]",
        registrations: "[{\"method\":\"query.page\",\"scope\":\"workspace\"}]");

    private static string SuccessResponse(
        string id = "request-1", string wire = "{}", string result = "{}") =>
        "{\"jsonrpc\":\"2.0\",\"id\":\"" + id + "\",\"wire\":" + wire +
        ",\"result\":" + result + "}";

    private static string ErrorWithCode(
        string code, string id = "request-1", string message = "Internal error") =>
        "{\"jsonrpc\":\"2.0\",\"id\":\"" + id + "\",\"wire\":{}," +
        "\"error\":{\"code\":" + code + ",\"message\":\"" + message + "\"}}";

    private static string TypedErrorWithCode(string code) =>
        "{\"jsonrpc\":\"2.0\",\"id\":\"request-1\",\"wire\":{}," +
        "\"error\":{\"code\":-32150,\"message\":\"Product data error\"," +
        "\"data\":{\"kind\":\"product_data_error\",\"message\":\"leak\"," +
        "\"code\":" + JsonSerializer.Serialize(code) +
        ",\"path\":null,\"details\":{},\"retryable\":false}}}";

    private static HttpResponseMessage Json(
        string body,
        HttpStatusCode status = HttpStatusCode.OK)
        => new(status)
        {
            Content = new StringContent(body, Encoding.UTF8, "application/json"),
        };

    private static RecordingHandler ProductHandler(
        Func<HttpRequestMessage, HttpResponseMessage> rpc)
        => new(request => request.RequestUri!.AbsolutePath.EndsWith(
                "/capabilities",
                StringComparison.Ordinal)
            ? Json(ProductCapabilities())
            : rpc(request));

    private sealed class RecordingHandler : HttpMessageHandler
    {
        private readonly Func<
            HttpRequestMessage,
            CancellationToken,
            Task<HttpResponseMessage>> _response;

        public RecordingHandler(Func<HttpRequestMessage, HttpResponseMessage> response)
            : this((request, _) => Task.FromResult(response(request)))
        {
        }

        public RecordingHandler(Func<
            HttpRequestMessage,
            CancellationToken,
            Task<HttpResponseMessage>> response)
        {
            _response = response;
        }

        public int SendCount { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken)
        {
            SendCount++;
            return _response(request, cancellationToken);
        }
    }

    private sealed class CallbackReadStream(
        Func<Memory<byte>, CancellationToken, ValueTask<int>> read)
        : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position
        {
            get => throw new NotSupportedException();
            set => throw new NotSupportedException();
        }

        public override int Read(byte[] buffer, int offset, int count)
            => read(buffer.AsMemory(offset, count), CancellationToken.None)
                .AsTask().GetAwaiter().GetResult();

        public override ValueTask<int> ReadAsync(
            Memory<byte> buffer,
            CancellationToken cancellationToken = default)
            => read(buffer, cancellationToken);

        public override void Flush() => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin)
            => throw new NotSupportedException();
        public override void SetLength(long value)
            => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count)
            => throw new NotSupportedException();
    }
}
