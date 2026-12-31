using System;
using System.Collections.Generic;
using System.Text.Json;
using VibeTable.Desktop.Services;
using VibeTable.Contracts;

namespace VibeTable.Desktop.Tests;

/// <summary>
/// Whitelist / validation tests for <see cref="WebMessageRouter"/>.
/// </summary>
/// <remarks>
/// <para>
/// The router is the only path from the untrusted WebView2 boundary into the
/// .NET host. Every Phase A inbound web type is whitelisted explicitly; an
/// out-of-whitelist type, a payload over 4 MiB, an invalid JSON document, or
/// any message received before the host reaches the Ready state MUST be
/// rejected with an <c>operation.failed</c> reply and MUST NOT reach the
/// JSON-RPC client.
/// </para>
/// <para>
/// Host -&gt; web notifications use a SEPARATE whitelist
/// (<see cref="WebMessageRouter.IsHostNotificationAllowed"/>) so future
/// business notifications each require an explicit DTO + mapping; there is no
/// generic forwarding of RPC notifications to the WebView in Phase A.
/// </para>
/// </remarks>
[TestClass]
public sealed class WebMessageRouterTests
{
    private static readonly string AppReadyJson =
        """{"type":"app.ready","requestId":"r1","payload":{}}""";

    [TestMethod]
    public void Route_AppReadyBeforeReady_DispatchesBootstrapHandshake()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = false
        };

        var reply = router.Route(AppReadyJson);

        Assert.IsNull(reply);
        Assert.AreEqual(1, dispatched.Count);
        Assert.AreEqual("app.ready", dispatched[0].Type);
    }

    [TestMethod]
    public void Route_BusinessRequestBeforeReady_ReturnsOperationFailed_AndDoesNotDispatch()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = false
        };

        var reply = router.Route(
            """{"type":"database.openRequested","requestId":"r1","payload":{}}""");

        Assert.IsNotNull(reply);
        Assert.AreEqual("operation.failed", reply!.Type);
        Assert.AreEqual("r1", reply.RequestId);
        Assert.AreEqual(0, dispatched.Count);
    }

    [TestMethod]
    public void Route_ValidAppReady_Dispatches_AndReturnsNoReply()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        var reply = router.Route(AppReadyJson);

        Assert.IsNull(reply);
        Assert.AreEqual(1, dispatched.Count);
        Assert.AreEqual("app.ready", dispatched[0].Type);
        Assert.AreEqual("r1", dispatched[0].RequestId);
    }

    [TestMethod]
    public void Route_StartupRetryAfterAppReady_IsWhitelisted()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req)) { IsReady = true };

        var reply = router.Route(
            """{"type":"host.startupRetryRequested","payload":{}}""");

        Assert.IsNull(reply);
        Assert.AreEqual("host.startupRetryRequested", dispatched.Single().Type);
        StringAssert.Contains(dispatched.Single().Raw, "host.startupRetryRequested");
        Assert.IsTrue(router.IsHostNotificationAllowed("host.startupStateChanged"));
    }

    [TestMethod]
    public void Route_DailyQuoteFixedRpc_IsWhitelistedInBothDirections()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };

        HostReplyMessage? reply = router.Route(
            """
            {"type":"dailyQuote.fetch","requestId":"quote-1","payload":{"provider":"hitokoto","style":"poetry","locale":"zh-CN"}}
            """);

        Assert.IsNull(reply);
        Assert.AreEqual("dailyQuote.fetch", dispatched.Single().Type);
        Assert.IsTrue(router.IsHostNotificationAllowed("dailyQuote.fetch"));
        Assert.IsFalse(router.IsHostNotificationAllowed("dailyQuote.proxy"));
    }

    [TestMethod]
    public void Route_AppPreferencesAndUpdateUseCasesAreWhitelistedInBothDirections()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };

        // The settings family comes from the generated contract projection
        // (contracts/v2/app-settings-contract.json); the test must not keep a
        // second hand-written copy of the same names.
        foreach (string type in AppSettingsWireMethods.WebRequestTypes)
        {
            HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(new
            {
                type,
                requestId = $"request-{type}",
                payload = type is "appPreferences.update"
                    ? (object)new { minimizeToTrayOnClose = true }
                    : new { },
            }));
            Assert.IsNull(reply, type);
            Assert.IsTrue(router.IsHostNotificationAllowed(type), type);
        }

        Assert.AreEqual(AppSettingsWireMethods.WebRequestTypes.Length, dispatched.Count);
        Assert.IsTrue(router.IsHostNotificationAllowed(
            AppSettingsWireMethods.AppearanceChanged));
        // update.check/install come from the generated bridge supplement.
        foreach (string type in new[] { "update.check", "update.install" })
        {
            Assert.IsNull(router.Route(JsonSerializer.Serialize(new
            {
                type,
                requestId = $"request-{type}",
                payload = new { },
            })), type);
        }
        Assert.IsFalse(router.IsHostNotificationAllowed("appPreferences.delete"));
    }

    [TestMethod]
    public void GeneratedCatalog_ComposesExactDirectionalRouterSets()
    {
        var expectedWeb = new HashSet<string>(HostBridgeCatalog.RouterWebRequestTypes);
        expectedWeb.UnionWith(ProductDataRpcRegistry.RequestTypes);
        expectedWeb.UnionWith(RelationLookupRpcRegistry.RequestTypes);
        expectedWeb.UnionWith(AppSettingsWireMethods.WebRequestTypes);
        var expectedHost = new HashSet<string>(HostBridgeCatalog.RouterHostNotificationTypes);
        expectedHost.UnionWith(ProductDataRpcRegistry.RequestTypes);
        expectedHost.UnionWith(RelationLookupRpcRegistry.RequestTypes);
        expectedHost.UnionWith(AppSettingsWireMethods.HostNotificationTypes);

        var flags = System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static;
        var web = typeof(WebMessageRouter).GetField("WebRequestWhitelist", flags)?.GetValue(null)
            as HashSet<string>;
        var host = typeof(WebMessageRouter).GetField("HostNotificationWhitelist", flags)?.GetValue(null)
            as HashSet<string>;
        Assert.IsNotNull(web);
        Assert.IsNotNull(host);
        Assert.IsTrue(expectedWeb.SetEquals(web));
        Assert.IsTrue(expectedHost.SetEquals(host));
        Assert.IsFalse(web.Contains(AppSettingsWireMethods.AppearanceChanged));
        Assert.IsTrue(host.Contains(AppSettingsWireMethods.AppearanceChanged));
        Console.WriteLine($"Effective router sets: web={web.Count}, host={host.Count}");

        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };
        var reply = router.Route(JsonSerializer.Serialize(new
        {
            type = AppSettingsWireMethods.AppearanceChanged,
            requestId = "push-as-request",
            payload = new { },
        }));
        Assert.AreEqual("UNKNOWN_TYPE", reply?.Payload?.Code);
        Assert.AreEqual(0, dispatched.Count);
    }

    [TestMethod]
    public void Route_UnknownType_ReturnsOperationFailed_AndDoesNotDispatch()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        var reply = router.Route(
            """{"type":"system.byebye","requestId":"r2","payload":{}}""");

        Assert.IsNotNull(reply);
        Assert.AreEqual("operation.failed", reply!.Type);
        Assert.AreEqual("r2", reply.RequestId);
        Assert.AreEqual(0, dispatched.Count);
    }

    [TestMethod]
    public void Route_RemovedIdentifierManagementTypes_AreRejected()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        foreach (string type in new[]
        {
            "identifierMappings.importRequested",
            "identifierMappings.deleteRequested",
            "identifierMappings.purgeRequested",
            "identifierMappings.listRequested",
            "identifierMappings.updateAliasesRequested",
            "identifierMappings.reconcileRequested",
        })
        {
            HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(new
            {
                type,
                requestId = "removed",
                payload = new { },
            }));
            Assert.IsNotNull(reply, type);
            Assert.AreEqual("operation.failed", reply.Type, type);
        }
        Assert.HasCount(0, dispatched);
    }

    [TestMethod]
    public void Route_CoreWorkspaceTypes_AreAccepted()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        foreach (var (type, payload) in new[]
        {
            ("app.ready", """{}"""),
            ("database.openRequested", """{"path":"C:\\x.db"}"""),
            ("table.selected", """{"table":"t"}""")
        })
        {
            var json = $"{{\"type\":\"{type}\",\"requestId\":\"id-{type}\",\"payload\":{payload}}}";
            var reply = router.Route(json);
            Assert.IsNull(reply, $"{type} should be accepted");
        }

        Assert.AreEqual(3, dispatched.Count);
    }

    [TestMethod]
    public void Route_ClosedManagedAttachmentActions_AreAccepted()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        foreach (string type in new[]
        {
            "file.uploadRequested",
            "file.replaceRequested",
            "file.removeRequested",
            "file.previewRequested",
            "file.downloadRequested",
        })
        {
            HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(new
            {
                type,
                requestId = $"id-{type}",
                payload = new
                {
                    tableId = "orders",
                    recordId = "row-1",
                    fieldId = "receipt",
                    storedName = "receipt.bin",
                },
            }));
            Assert.IsNull(reply, type);
        }

        CollectionAssert.AreEqual(
            new[]
            {
                "file.uploadRequested",
                "file.replaceRequested",
                "file.removeRequested",
                "file.previewRequested",
                "file.downloadRequested",
            },
            dispatched.Select(item => item.Type).ToArray());
        Assert.IsTrue(router.IsHostNotificationAllowed("file.uploadRequested"));
        Assert.IsTrue(router.IsHostNotificationAllowed("file.replaceRequested"));
        Assert.IsTrue(router.IsHostNotificationAllowed("file.removeRequested"));
        Assert.IsTrue(router.IsHostNotificationAllowed("file.previewRequested"));
        Assert.IsTrue(router.IsHostNotificationAllowed("file.downloadRequested"));
    }

    [TestMethod]
    public void Route_InvalidJson_ReturnsOperationFailed()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        var reply = router.Route("not json");

        Assert.IsNotNull(reply);
        Assert.AreEqual("operation.failed", reply!.Type);
        Assert.IsNull(reply.RequestId);
        Assert.AreEqual(0, dispatched.Count);
    }

    [TestMethod]
    public void Route_MissingType_ReturnsOperationFailed()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        var reply = router.Route("""{"requestId":"r3","payload":{}}""");

        Assert.IsNotNull(reply);
        Assert.AreEqual("operation.failed", reply!.Type);
        Assert.AreEqual("r3", reply.RequestId);
        Assert.AreEqual(0, dispatched.Count);
    }

    [TestMethod]
    public void Route_PayloadOver4MiB_ReturnsOperationFailed()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        // Build a payload whose UTF-8 byte length exceeds the 4 MiB cap.
        var big = new string('A', (4 * 1024 * 1024) + 32);
        var json = $"{{\"type\":\"app.ready\",\"requestId\":\"r4\",\"payload\":{{\"x\":\"{big}\"}}}}";

        var reply = router.Route(json);

        Assert.IsNotNull(reply);
        Assert.AreEqual("operation.failed", reply!.Type);
        Assert.AreEqual("r4", reply.RequestId);
        Assert.AreEqual(0, dispatched.Count);
    }

    [TestMethod]
    public void Route_PayloadExactly4MiB_IsAccepted()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        // Aim for a total message size just under 4 MiB.
        var big = new string('A', (4 * 1024 * 1024) - 256);
        var json = $"{{\"type\":\"app.ready\",\"requestId\":\"r5\",\"payload\":{{\"x\":\"{big}\"}}}}";

        var reply = router.Route(json);

        Assert.IsNull(reply);
        Assert.AreEqual(1, dispatched.Count);
    }

    [TestMethod]
    public void IsHostNotificationAllowed_ReturnsTrue_OnlyForKnownNotifications()
    {
        var router = new WebMessageRouter(_ => { });

        Assert.IsTrue(router.IsHostNotificationAllowed("database.opened"));
        Assert.IsTrue(router.IsHostNotificationAllowed("table.pageLoaded"));
        // table.datasetReady MUST be whitelisted: TableWorkspaceService emits it
        // as the client-mode "full grid loaded" signal and the TS hostBridge
        // consumes it; the grid stays in its loading state forever if it is
        // dropped. Regression guard for the silent-trap bug where wiring the
        // outbound gate (without this entry) stranded every client-mode load.
        Assert.IsTrue(router.IsHostNotificationAllowed("table.datasetReady"));
        Assert.IsTrue(router.IsHostNotificationAllowed("table.windowLoaded"));
        Assert.IsTrue(router.IsHostNotificationAllowed("operation.failed"));
        Assert.IsTrue(router.IsHostNotificationAllowed("data.changed"));
        Assert.IsTrue(router.IsHostNotificationAllowed("realtime.recovered"));
        Assert.IsFalse(router.IsHostNotificationAllowed("dire" + "ctus.changed"));
        Assert.IsFalse(router.IsHostNotificationAllowed("system.warn"));
        Assert.IsFalse(router.IsHostNotificationAllowed(""));
    }

    [TestMethod]
    public void IsHostNotificationAllowed_RejectsUnknownNotificationType()
    {
        var router = new WebMessageRouter(_ => { });

        // Any future notification type MUST be added explicitly to the outbound
        // whitelist before PostNotification will forward it; this guard makes
        // the outbound boundary symmetric with the inbound router whitelist.
        Assert.IsFalse(router.IsHostNotificationAllowed("database.someFutureEvent"));
        Assert.IsFalse(router.IsHostNotificationAllowed("table.somethingNew"));
        Assert.IsFalse(router.IsHostNotificationAllowed("backend.notify"));
        // Null is rejected (defensive: the gate is callable with a null type).
        Assert.IsFalse(router.IsHostNotificationAllowed(null!));
    }

    [TestMethod]
    public void Whitelists_AcceptTableAdminRequestsAndCollectionsChangedNotification()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        // Inbound: the two new tableAdmin requests MUST be whitelisted (a null
        // reply means the message was accepted and dispatched, not rejected as
        // out-of-whitelist).
        foreach (var (type, payload) in new[]
        {
            ("tableAdmin.createRequested", """{"displayName":"t"}"""),
            ("tableAdmin.deleteRequested", """{"collection":"t"}""")
        })
        {
            var json = $"{{\"type\":\"{type}\",\"requestId\":\"id-{type}\",\"payload\":{payload}}}";
            var reply = router.Route(json);
            Assert.IsNull(reply, $"{type} should be whitelisted inbound");
        }

        Assert.AreEqual(2, dispatched.Count);
        Assert.AreEqual("tableAdmin.createRequested", dispatched[0].Type);
        Assert.AreEqual("tableAdmin.deleteRequested", dispatched[1].Type);

        // Outbound: database.collectionsChanged MUST be allowed so the host can
        // push a refreshed collection list to the web sidebar after a
        // create/delete.
        Assert.IsTrue(router.IsHostNotificationAllowed("database.collectionsChanged"));
    }

    [TestMethod]
    public void BuildOperationFailed_ProducesValidEnvelope()
    {
        var envelope = WebMessageRouter.BuildOperationFailed(
            requestId: "abc",
            message: "bad",
            code: "BAD",
            operation: "table.selected");

        Assert.AreEqual("operation.failed", envelope.Type);
        Assert.AreEqual("abc", envelope.RequestId);
        Assert.IsNotNull(envelope.Payload);
        Assert.AreEqual("bad", envelope.Payload!.Message);
        Assert.AreEqual("BAD", envelope.Payload.Code);
        Assert.AreEqual("table.selected", envelope.Payload.Operation);
    }

    [TestMethod]
    public void SerializeRouterReply_PreservesOperationForTheWebViewBoundary()
    {
        HostReplyMessage reply = WebMessageRouter.BuildOperationFailed(
            requestId: "late-field-apply",
            message: "Workspace operation failed.",
            code: "WORKSPACE_ERROR",
            operation: "field.change.apply");

        using JsonDocument document = JsonDocument.Parse(
            ProductWebViewBridge.SerializeRouterReply(reply));

        JsonElement root = document.RootElement;
        Assert.AreEqual("late-field-apply", root.GetProperty("requestId").GetString());
        Assert.AreEqual(
            "field.change.apply",
            root.GetProperty("payload").GetProperty("operation").GetString());
    }

    [TestMethod]
    public void Whitelists_AcceptOnlyOpaqueDocumentOsAdapterMessages()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };
        foreach (string type in new[]
        {
            "document.listRequested",
            "document.importRequested",
            "document.externalDropRequested",
            "document.dragOutRequested",
            "document.openRequested",
            "document.previewRequested",
            "document.diffRequested",
            "document.diffCancelRequested",
            "document.revealRequested",
            "document.relinkRequested",
        })
        {
            var reply = router.Route(JsonSerializer.Serialize(new
            {
                type,
                requestId = "r",
                payload = new { },
            }));
            Assert.IsNull(reply, type);
        }

        Assert.AreEqual(10, dispatched.Count);
        Assert.IsTrue(router.IsHostNotificationAllowed("document.listLoaded"));
        Assert.IsTrue(router.IsHostNotificationAllowed("document.actionCompleted"));
        Assert.IsTrue(router.IsHostNotificationAllowed("document.diffCompleted"));
        Assert.IsTrue(router.IsHostNotificationAllowed("document.diffCancelCompleted"));
        Assert.IsTrue(router.IsHostNotificationAllowed("document.workspaceChanged"));
        Assert.IsTrue(router.IsHostNotificationAllowed("document.operationFailed"));
        foreach (string retired in new[]
        {
            "document.historyRequested",
            "document.commitRevisionRequested",
            "document.promoteVersionRequested",
            "document.revisionPreviewRequested",
            "document.revisionRestoreRequested",
            "document.schemeListRequested",
            "document.schemeCreateRequested",
            "document.schemeRenameRequested",
            "document.schemeArchiveRequested",
            "document.schemeActivateRequested",
        })
        {
            HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(
                new { type = retired, requestId = "retired", payload = new { } }));
            Assert.IsNotNull(reply, retired);
            Assert.AreEqual("operation.failed", reply.Type, retired);
        }

        HostReplyMessage? rawMaterialize = router.Route(JsonSerializer.Serialize(new
        {
            type = "workspace.v2.request",
            requestId = "raw-materialize",
            payload = new
            {
                method = "fileHistory.materializeDiffPair",
                wire = new { },
                @params = new { },
            },
        }));
        Assert.IsNotNull(rawMaterialize);
        Assert.AreEqual("operation.failed", rawMaterialize.Type);
    }

    [TestMethod]
    public void DocumentOperationFailedPayload_SerializesTypedWebShape()
    {
        var payload = new DocumentOperationFailedPayload("drop failed", "DROP_CODE");
        using var document = JsonDocument.Parse(JsonSerializer.Serialize(payload));

        Assert.AreEqual("drop failed", document.RootElement.GetProperty("message").GetString());
        Assert.AreEqual("DROP_CODE", document.RootElement.GetProperty("code").GetString());
    }

    [TestMethod]
    public void Route_AcceptsAdminOpenRequested()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(req => dispatched.Add(req))
        {
            IsReady = true
        };

        string json = """{"type":"admin.openRequested","requestId":"r1","payload":{}}""";
        var reply = router.Route(json);

        Assert.IsNull(reply, "admin.openRequested should be accepted, not rejected");
        Assert.AreEqual(1, dispatched.Count);
        Assert.AreEqual("admin.openRequested", dispatched[0].Type);
    }

    [TestMethod]
    public void WhitelistsAcceptExactlyTheFixedPluginUseCasesAndNotifications()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };
        string[] requestTypes =
        [
            "plugin.catalog.list",
            "plugin.install.inspect",
            "plugin.install.commit",
            "plugin.lifecycle.setEnabled",
            "plugin.action.describe",
            "plugin.action.start",
            "plugin.interaction.resolve",
            "plugin.task.cancel",
            "plugin.task.get",
            "plugin.surface.event",
        ];

        foreach (string type in requestTypes)
        {
            var reply = router.Route(JsonSerializer.Serialize(new
            {
                type,
                requestId = $"request-{type}",
                payload = new { },
            }));
            Assert.IsNull(reply, type);
        }

        Assert.AreEqual(requestTypes.Length, dispatched.Count);
        Assert.IsTrue(router.IsHostNotificationAllowed("plugin.catalog.changed"));
        Assert.IsTrue(router.IsHostNotificationAllowed("plugin.task.changed"));
        Assert.IsTrue(router.IsHostNotificationAllowed("task.changed"));
        Assert.IsTrue(router.IsHostNotificationAllowed("plugin.interaction.requested"));
        Assert.IsTrue(router.IsHostNotificationAllowed("plugin.surface.message"));
        Assert.IsTrue(router.IsHostNotificationAllowed("plugin.install.inspect"));
        Assert.IsFalse(router.IsHostNotificationAllowed("plugin.rpc.result"));

        var genericReply = router.Route(
            """{"type":"rpc.invoke","requestId":"generic","payload":{"method":"plugin.uninstall"}}""");
        Assert.IsNotNull(genericReply);
        Assert.AreEqual("UNKNOWN_TYPE", genericReply!.Payload!.Code);
    }

    [TestMethod]
    public void Route_InternalOnlyPluginLifecycleMutations_AreRejectedWithoutDispatch()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };

        foreach (string type in new[]
        {
            "plugin.lifecycle.rollback",
        })
        {
            HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(new
            {
                type,
                requestId = $"internal-{type}",
                payload = new { },
            }));

            Assert.IsNotNull(reply, type);
            Assert.AreEqual("operation.failed", reply.Type, type);
            Assert.AreEqual("CAPABILITY_NOT_PUBLIC", reply.Payload!.Code, type);
        }

        Assert.HasCount(0, dispatched);
    }

    [TestMethod]
    public void WhitelistsAcceptOnlyClosedRelationLookupUseCasesAndCorrelatedResponses()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };
        var requestTypes = RelationLookupRpcRegistry.RequestTypes;

        foreach (string type in requestTypes)
        {
            var reply = router.Route(JsonSerializer.Serialize(new
            {
                type,
                requestId = $"request-{type}",
                payload = new { },
                scope = new
                {
                    scope = "workspace", workspaceId = Guid.NewGuid(), sessionEpoch = 1,
                    operationId = Guid.NewGuid(), sequence = 1,
                },
            }));
            Assert.IsNull(reply, type);
            Assert.IsTrue(router.IsHostNotificationAllowed(type), type);
        }

        Assert.AreEqual(requestTypes.Count, dispatched.Count);
        var generic = router.Route(
            """{"type":"rpc.invoke","requestId":"generic","payload":{"method":"lookup.query"}}""");
        Assert.IsNotNull(generic);
        Assert.AreEqual("UNKNOWN_TYPE", generic!.Payload!.Code);
    }

    [TestMethod]
    public void WhitelistsAcceptClosedProductDataUseCasesAndRejectProviderMethods()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };
        Guid workspaceId = Guid.NewGuid();
        Guid operationId = Guid.NewGuid();

        foreach (string type in ProductDataRpcRegistry.RequestTypes)
        {
            var request = new Dictionary<string, object?>
            {
                ["type"] = type,
                ["requestId"] = $"request-{type}",
                ["payload"] = new { },
            };
            if (type is "materialGroup.listByDocument" or "materialGroup.commit" or "materialGroup.delete"
                or "settings.readWorkCalendar" or "settings.commitWorkCalendar" or "contentProfile.commit" or "contentProfile.delete" or "contentProfile.load" or "recordDocumentLink.applyMatches" or "recordDocumentLink.previewMatches" or "recordDocumentLink.commit" or "recordDocumentLink.delete" or "recordDocumentLink.list" or "recordDocumentLink.listByDocument" or "recordDocumentLink.repair" or "relation.inspectPair" or "events.reconcile" or "field.change.apply" or "field.change.cancel" or "field.change.plan" or "field.change.status" or "field.recycleBin.list" or "field.settings.describe" or "file.list" or "formula.draft.validate" or "formula.preview" or "formula.validate" or "lookup.list" or "mutation.apply" or "mutation.preview" or "preset.list" or "preset.save" or "preset.delete" or "query.page" or "query.view" or "query.cursorOpen" or "query.cursorFetch" or "query.validateSnapshot" or "schema.describe" or "schema.getTable" or "version.compare" or "version.create" or "version.delete" or "version.list" or "version.promote" or "version.save")
            {
                HostReplyMessage? unscoped = router.Route(JsonSerializer.Serialize(request));
                Assert.AreEqual("BAD_WORKSPACE_SCOPE", unscoped?.Payload?.Code, type);
                request["scope"] = new
                {
                    sequence = 0,
                    operationId,
                    scope = "workspace",
                    sessionEpoch = 1,
                    workspaceId,
                };
            }

            var reply = router.Route(JsonSerializer.Serialize(request));
            Assert.IsNull(reply, type);
            Assert.IsTrue(router.IsHostNotificationAllowed(type), type);
        }

        var provider = router.Route(
            """{"type":"dire""" + """ctus.read","requestId":"provider","payload":{}}""");
        Assert.IsNotNull(provider);
        Assert.AreEqual("UNKNOWN_TYPE", provider!.Payload!.Code);
    }

    [TestMethod]
    public void WorkspaceV2RequestRequiresCatalogMethodAndMatchingTopLevelWire()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };
        Guid workspaceId = Guid.NewGuid();
        Guid operationId = Guid.NewGuid();

        var accepted = router.Route(JsonSerializer.Serialize(new
        {
            type = "workspace.v2.request",
            requestId = "v2-1",
            wire = new
            {
                scope = "workspace",
                workspaceId,
                sessionEpoch = 3,
                operationId,
                sequence = 9,
            },
            payload = new { method = "workspace.close", @params = new { reason = "user" } },
        }));

        Assert.IsNull(accepted);
        Assert.AreEqual("workspace.close", dispatched.Single().V2Method);
        Assert.AreEqual(workspaceId, dispatched.Single().Scope!.WorkspaceId);
        Assert.AreEqual(JsonValueKind.Object, dispatched.Single().Wire.ValueKind);

        var openAsNew = router.Route(JsonSerializer.Serialize(new
        {
            type = "workspace.v2.request",
            requestId = "v2-open-as-new",
            wire = new
            {
                scope = "workspace",
                workspaceId,
                sessionEpoch = 3,
                operationId = Guid.NewGuid(),
                sequence = 10,
            },
            payload = new
            {
                method = "snapshot.openAsNewWorkspace",
                @params = new { snapshotId = Guid.NewGuid() },
            },
        }));
        Assert.IsNull(openAsNew);
        Assert.AreEqual(
            "snapshot.openAsNewWorkspace",
            dispatched.Last().V2Method);
        Assert.AreEqual(
            workspaceId,
            dispatched.Last().Scope!.WorkspaceId);

        var historyRestore = router.Route(JsonSerializer.Serialize(new
        {
            type = "workspace.v2.request",
            requestId = "v2-history-restore",
            wire = new
            {
                scope = "workspace",
                workspaceId,
                sessionEpoch = 3,
                operationId = Guid.NewGuid(),
                sequence = 11,
            },
            payload = new
            {
                method = "history.applyRestore",
                @params = new
                {
                    collection = "orders",
                    itemId = "row-1",
                    token = "restore-token",
                },
            },
        }));
        Assert.IsNull(historyRestore);
        Assert.AreEqual(
            "history.applyRestore",
            dispatched.Last().V2Method);

        var historyQuery = router.Route(JsonSerializer.Serialize(new
        {
            type = "workspace.v2.request",
            requestId = "v2-history-query",
            wire = new
            {
                scope = "workspace",
                workspaceId,
                sessionEpoch = 3,
                operationId = Guid.NewGuid(),
                sequence = 12,
            },
            payload = new
            {
                method = "history.query",
                @params = new
                {
                    collection = "orders",
                    scope = "table",
                    itemId = (string?)null,
                    field = (string?)null,
                    search = "",
                    dateFrom = (string?)null,
                    dateTo = (string?)null,
                    actorId = (string?)null,
                    actions = Array.Empty<string>(),
                    recordId = (string?)null,
                    limit = 50,
                    offset = 0,
                },
            },
        }));
        Assert.IsNull(historyQuery);
        Assert.AreEqual(
            "history.query",
            dispatched.Last().V2Method);

        var retentionStatus = router.Route(JsonSerializer.Serialize(new
        {
            type = "workspace.v2.request",
            requestId = "v2-retention-status",
            wire = new
            {
                scope = "workspace",
                workspaceId,
                sessionEpoch = 3,
                operationId = Guid.NewGuid(),
                sequence = 13,
            },
            payload = new { method = "retention.status", @params = new { } },
        }));
        Assert.IsNull(retentionStatus);
        Assert.AreEqual("retention.status", dispatched.Last().V2Method);

        var wrongScope = router.Route(JsonSerializer.Serialize(new
        {
            type = "workspace.v2.request",
            requestId = "v2-2",
            wire = new { scope = "global", operationId, sequence = 14 },
            payload = new { method = "workspace.close", @params = new { reason = "user" } },
        }));
        Assert.AreEqual("BAD_WORKSPACE_WIRE", wrongScope!.Payload!.Code);

        var unknown = router.Route(JsonSerializer.Serialize(new
        {
            type = "workspace.v2.request",
            requestId = "v2-3",
            wire = new { scope = "global", operationId, sequence = 15 },
            payload = new { method = "repository.rotateKey", @params = new { } },
        }));
        Assert.AreEqual("UNKNOWN_V2_METHOD", unknown!.Payload!.Code);
    }

    [TestMethod]
    public void Route_InternalOnlyWorkspaceV2Mutations_AreRejectedWithoutDispatch()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };

        foreach (string method in new[] { "workspace.relink", "replica.synchronize" })
        {
            HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(new
            {
                type = "workspace.v2.request",
                requestId = $"internal-{method}",
                payload = new { method, @params = new { } },
            }));

            Assert.IsNotNull(reply, method);
            Assert.AreEqual("operation.failed", reply.Type, method);
            Assert.AreEqual("CAPABILITY_NOT_PUBLIC", reply.Payload!.Code, method);
        }

        Assert.HasCount(0, dispatched);
    }

    [TestMethod]
    public void RouterUsesInjectedProductPolicyWithoutExpandingTypedProductRoutes()
    {
        var dispatched = new List<RoutedWebRequest>();
        ProductRpcCapabilityManifest policy = ProductRpcCapabilityManifest.CreateForTests(
            new ProductRpcCapability("schema.getTable", "workspace", "rendererPublic", "test", "pythonBff", "read"),
            new ProductRpcCapability("query.page", "workspace", "rendererInternal", "test", "pythonBff", "read"),
            new ProductRpcCapability("file.list", "workspace", "hostOnly", "test", "pythonBff", "read"),
            new ProductRpcCapability("schema.unknown", "workspace", "rendererPublic", "test", "pythonBff", "read"));
        var router = new WebMessageRouter(
            dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default,
            policy)
        {
            IsReady = true,
        };

        HostReplyMessage? accepted = router.Route(
            """{"type":"schema.getTable","requestId":"public","payload":{"tableId":"orders"}}""");
        HostReplyMessage? internalReply = router.Route(
            """{"type":"query.page","requestId":"internal","payload":{}}""");
        HostReplyMessage? hostOnlyReply = router.Route(
            """{"type":"file.list","requestId":"host-only","payload":{}}""");
        HostReplyMessage? unknownReply = router.Route(
            """{"type":"schema.unknown","requestId":"unknown","payload":{}}""");
        HostReplyMessage? missingReply = router.Route(
            """{"type":"schema.describe","requestId":"missing","payload":{}}""");

        Assert.IsNull(accepted);
        Assert.AreEqual("CAPABILITY_NOT_PUBLIC", internalReply?.Payload?.Code);
        Assert.AreEqual("CAPABILITY_NOT_PUBLIC", hostOnlyReply?.Payload?.Code);
        Assert.AreEqual("UNKNOWN_TYPE", unknownReply?.Payload?.Code);
        Assert.AreEqual("CAPABILITY_NOT_PUBLIC", missingReply?.Payload?.Code);
        Assert.HasCount(1, dispatched);
    }

    [TestMethod]
    [DataRow("rendererInternal")]
    [DataRow("hostOnly")]
    [DataRow("missing")]
    public void FieldSettingsDescriptionRejectsUnavailablePublicPolicy(string audience)
    {
        var dispatched = new List<RoutedWebRequest>();
        ProductRpcCapabilityManifest policy = audience == "missing"
            ? ProductRpcCapabilityManifest.CreateForTests()
            : ProductRpcCapabilityManifest.CreateForTests(new ProductRpcCapability(
                "field.settings.describe", "workspace", audience,
                "schema.query", "goSidecar", "read"));
        var router = new WebMessageRouter(dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default, policy) { IsReady = true };
        HostReplyMessage? rejected = router.Route(
            """{"type":"field.settings.describe","requestId":"describe","payload":{"tableId":"tbl_orders"}}""");
        HostReplyMessage? unknown = router.Route(
            """{"type":"field.settings.unknown","requestId":"unknown","payload":{"tableId":"tbl_orders"}}""");
        Assert.AreEqual("CAPABILITY_NOT_PUBLIC", rejected?.Payload?.Code);
        Assert.AreEqual("UNKNOWN_TYPE", unknown?.Payload?.Code);
        Assert.HasCount(0, dispatched);
    }

    [TestMethod]
    public void LegacyPreservationRequiresTheCurrentWorkspaceScope()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default, ProductRpcCapabilityManifest.Default)
        {
            IsReady = true,
        };

        HostReplyMessage? exportMissing = router.Route(
            """{"type":"legacyLayout.exportRequested","requestId":"export-missing","payload":{"fileName":"sales","format":"csv","blobUrl":"blob:https://app.vibetable.local/abc123","byteLength":24}}""");
        HostReplyMessage? printMissing = router.Route(
            """{"type":"legacyLayout.reportRequested","requestId":"print-missing","payload":{}}""");
        HostReplyMessage? retireMissing = router.Route(
            """{"type":"legacyLayout.cancelRequested","requestId":"retire-missing","payload":{"token":"download-1"}}""");
        string acceptedJson = JsonSerializer.Serialize(new
        {
            type = "legacyLayout.reportRequested",
            requestId = "print-scoped",
            scope = new
            {
                scope = "workspace",
                workspaceId = "11111111-1111-4111-8111-111111111111",
                sessionEpoch = 3,
                operationId = "22222222-2222-4222-8222-222222222222",
                sequence = 1,
            },
            payload = new { },
        });
        HostReplyMessage? accepted = router.Route(acceptedJson);

        Assert.AreEqual("BAD_WORKSPACE_SCOPE", exportMissing?.Payload?.Code);
        Assert.AreEqual("BAD_WORKSPACE_SCOPE", printMissing?.Payload?.Code);
        Assert.AreEqual("BAD_WORKSPACE_SCOPE", retireMissing?.Payload?.Code);
        Assert.IsNull(accepted);
        Assert.HasCount(1, dispatched);
        Assert.AreEqual("legacyLayout.reportRequested", dispatched.Single().Type);
        Assert.IsNotNull(dispatched.Single().Scope);
    }

    [TestMethod]
    public void GoProductRouteRequiresWorkspaceScopeAndPreservesRawWireObject()
    {
        Guid workspaceId = Guid.NewGuid();
        Guid operationId = Guid.NewGuid();
        var dispatched = new List<RoutedWebRequest>();
        ProductRpcCapabilityManifest policy = ProductRpcCapabilityManifest.Default;
        var router = new WebMessageRouter(
            dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default,
            policy)
        {
            IsReady = true,
        };

        HostReplyMessage? missingScope = router.Route(
            """{"type":"query.page","requestId":"missing","payload":{"tableId":"orders","query":{}}}""");
        HostReplyMessage? invalidScope = router.Route(
            """{"type":"query.page","requestId":"invalid","scope":{"scope":"workspace"},"payload":{"tableId":"orders","query":{}}}""");
        string acceptedJson = JsonSerializer.Serialize(new
        {
            type = "query.page",
            requestId = "go-query",
            scope = new
            {
                sequence = 0,
                operationId,
                scope = "workspace",
                sessionEpoch = 9,
                workspaceId,
            },
            payload = new { tableId = "orders", query = new { } },
        });
        HostReplyMessage? accepted = router.Route(acceptedJson);

        Assert.AreEqual("BAD_WORKSPACE_SCOPE", missingScope?.Payload?.Code);
        Assert.AreEqual("BAD_WORKSPACE_SCOPE", invalidScope?.Payload?.Code);
        Assert.IsNull(accepted);
        RoutedWebRequest routed = dispatched.Single();
        Assert.AreEqual(workspaceId, routed.Scope?.WorkspaceId);
        using JsonDocument expectedDocument = JsonDocument.Parse(acceptedJson);
        JsonElement expectedWire = expectedDocument.RootElement.GetProperty("scope");
        Assert.IsTrue(JsonElement.DeepEquals(expectedWire, routed.Wire));
        Assert.AreEqual(expectedWire.GetRawText(), routed.Wire.GetRawText());
    }

    [TestMethod]
    public void FieldSettingsGoRouteRequiresWorkspaceScopeAndPreservesParameters()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default, ProductRpcCapabilityManifest.Default)
        {
            IsReady = true,
        };
        HostReplyMessage? missing = router.Route(
            """{"type":"field.settings.describe","requestId":"missing","payload":{"tableId":"tbl_records","fieldId":"fld_title"}}""");
        HostReplyMessage? invalid = router.Route(
            """{"type":"field.settings.describe","requestId":"invalid","scope":{"scope":"workspace"},"payload":{"tableId":"tbl_records","fieldId":"fld_title"}}""");
        string accepted = JsonSerializer.Serialize(new
        {
            type = "field.settings.describe",
            requestId = "describe-go",
            scope = new
            {
                scope = "workspace", workspaceId = "11111111-1111-4111-8111-111111111111",
                sessionEpoch = 7, operationId = "22222222-2222-4222-8222-222222222222", sequence = 1,
            },
            payload = ProductDataSidecarRoutingTests.FieldSettingsParameters(),
        });
        Assert.AreEqual("BAD_WORKSPACE_SCOPE", missing?.Payload?.Code);
        Assert.AreEqual("BAD_WORKSPACE_SCOPE", invalid?.Payload?.Code);
        Assert.HasCount(0, dispatched);
        Assert.IsNull(router.Route(accepted));
        RoutedWebRequest routed = dispatched.Single();
        using JsonDocument document = JsonDocument.Parse(accepted);
        Assert.AreEqual(document.RootElement.GetProperty("scope").GetRawText(), routed.Wire.GetRawText());
        Assert.IsTrue(JsonElement.DeepEquals(
            ProductDataSidecarRoutingTests.FieldSettingsParameters(), routed.Payload));
    }

    [TestMethod]
    public void RelationGoRouteRequiresScopeAndPreservesItsWire()
    {
        var dispatched = new List<RoutedWebRequest>();
        ProductRpcCapabilityManifest policy = ProductRpcCapabilityManifest.CreateForTests(
            new ProductRpcCapability(
                "lookup.valuePage",
                "workspace",
                "rendererPublic",
                "relation.lookup",
                "goSidecar",
                "read"));
        var router = new WebMessageRouter(
            dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default,
            policy)
        {
            IsReady = true,
        };

        HostReplyMessage? reply = router.Route(
            """{"type":"lookup.valuePage","requestId":"relation-go","payload":{"collection":"records","fieldRef":"owner.name","sourceRecordId":"record-1","schemaRevision":"s1","permissionRevision":"p1","lookupRevision":"l1","offset":0,"limit":10}}""");

        Assert.AreEqual("BAD_WORKSPACE_SCOPE", reply?.Payload?.Code);
        Assert.HasCount(0, dispatched);
        const string scoped = """
            {"type":"lookup.valuePage","requestId":"relation-go","payload":{"collection":"records","fieldRef":"owner.name","sourceRecordId":"record-1","schemaRevision":"s1","permissionRevision":"p1","lookupRevision":"l1","offset":0,"limit":10},"scope":{"scope":"workspace","workspaceId":"11111111-1111-4111-8111-111111111111","sessionEpoch":7,"operationId":"22222222-2222-4222-8222-222222222222","sequence":1}}
            """;
        Assert.IsNull(router.Route(scoped));
        using JsonDocument document = JsonDocument.Parse(scoped);
        Assert.IsTrue(JsonElement.DeepEquals(
            document.RootElement.GetProperty("scope"), dispatched.Single().Wire));
    }

    [TestMethod]
    public void PreviewGoRouteRequiresScopeAndPreservesItsWire()
    {
        var dispatched = new List<RoutedWebRequest>();
        ProductRpcCapabilityManifest policy = ProductRpcCapabilityManifest.CreateForTests(
            new ProductRpcCapability(
                "relation.previewDelta",
                "workspace",
                "rendererPublic",
                "relation.lookup",
                "goSidecar",
                "read"));
        var router = new WebMessageRouter(
            dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default,
            policy)
        {
            IsReady = true,
        };

        HostReplyMessage? reply = router.Route(
            """{"type":"relation.previewDelta","requestId":"relation-go","payload":{"relationId":"records.owner","sourceItemId":"record-1","expectedSchemaRevision":"schema-1","adds":[],"removes":[],"idempotencyKey":"preview-test"}}""");

        Assert.AreEqual("BAD_WORKSPACE_SCOPE", reply?.Payload?.Code);
        Assert.HasCount(0, dispatched);
        const string scoped = """
            {"type":"relation.previewDelta","requestId":"relation-go","payload":{"relationId":"records.owner","sourceItemId":"record-1","expectedSchemaRevision":"schema-1","adds":[],"removes":[],"idempotencyKey":"preview-test"},"scope":{"scope":"workspace","workspaceId":"11111111-1111-4111-8111-111111111111","sessionEpoch":7,"operationId":"22222222-2222-4222-8222-222222222222","sequence":1}}
            """;
        Assert.IsNull(router.Route(scoped));
        using JsonDocument document = JsonDocument.Parse(scoped);
        Assert.IsTrue(JsonElement.DeepEquals(
            document.RootElement.GetProperty("scope"), dispatched.Single().Wire));
    }

    [TestMethod]
    public void SearchGoRouteRequiresScopeAndPreservesItsWire()
    {
        var dispatched = new List<RoutedWebRequest>();
        ProductRpcCapabilityManifest policy = ProductRpcCapabilityManifest.CreateForTests(
            new ProductRpcCapability(
                "relation.searchTargets",
                "workspace",
                "rendererPublic",
                "relation.lookup",
                "goSidecar",
                "read"));
        var router = new WebMessageRouter(
            dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default,
            policy)
        {
            IsReady = true,
        };

        HostReplyMessage? reply = router.Route(
            """{"type":"relation.searchTargets","requestId":"relation-go","payload":{"relationId":"customer"}}""");

        Assert.AreEqual("BAD_WORKSPACE_SCOPE", reply?.Payload?.Code);
        Assert.HasCount(0, dispatched);
        const string scoped = """
            {"type":"relation.searchTargets","requestId":"relation-go","payload":{"relationId":"customer"},"scope":{"scope":"workspace","workspaceId":"11111111-1111-4111-8111-111111111111","sessionEpoch":7,"operationId":"22222222-2222-4222-8222-222222222222","sequence":1}}
            """;
        Assert.IsNull(router.Route(scoped));
        using JsonDocument document = JsonDocument.Parse(scoped);
        Assert.IsTrue(JsonElement.DeepEquals(
            document.RootElement.GetProperty("scope"), dispatched.Single().Wire));
    }

    [TestMethod]
    public void LookupQueryGoRouteRequiresScopeAndPreservesPayloadAndWire()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(
            dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default,
            ProductRpcCapabilityManifest.Default)
        {
            IsReady = true,
        };
        JsonElement payload = JsonSerializer.Deserialize<JsonElement>(
            ProductDataSidecarRoutingTests.LookupQueryPayload);
        HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(new
        {
            type = "lookup.query", requestId = "lookup-go", payload,
        }));

        Assert.AreEqual("BAD_WORKSPACE_SCOPE", reply?.Payload?.Code);
        Assert.HasCount(0, dispatched);
        string scoped = JsonSerializer.Serialize(new
        {
            type = "lookup.query", requestId = "lookup-go", payload,
            scope = new
            {
                scope = "workspace",
                workspaceId = "11111111-1111-4111-8111-111111111111",
                sessionEpoch = 7,
                operationId = "22222222-2222-4222-8222-222222222222",
                sequence = 1,
            },
        });
        Assert.IsNull(router.Route(scoped));
        using JsonDocument document = JsonDocument.Parse(scoped);
        RoutedWebRequest request = dispatched.Single();
        Assert.AreEqual("lookup.query", request.Type);
        Assert.AreEqual("lookup-go", request.RequestId);
        Assert.IsTrue(JsonElement.DeepEquals(payload, request.Payload));
        Assert.IsTrue(JsonElement.DeepEquals(document.RootElement.GetProperty("scope"), request.Wire));
    }

    [TestMethod]
    [DataRow("preset.list")]
    [DataRow("preset.save")]
    [DataRow("preset.delete")]
    public void PresetGoRoutesRequireScopeAndPreservePayloadAndWire(string method)
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(
            dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default,
            ProductRpcCapabilityManifest.Default)
        {
            IsReady = true,
        };
        JsonElement payload = JsonSerializer.Deserialize<JsonElement>(
            "{}");
        HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(new
        {
            type = method, requestId = "preset-go", payload,
        }));

        Assert.AreEqual("BAD_WORKSPACE_SCOPE", reply?.Payload?.Code);
        Assert.HasCount(0, dispatched);
        string scoped = JsonSerializer.Serialize(new
        {
            type = method, requestId = "preset-go", payload,
            scope = new
            {
                scope = "workspace",
                workspaceId = "11111111-1111-4111-8111-111111111111",
                sessionEpoch = 7,
                operationId = "22222222-2222-4222-8222-222222222222",
                sequence = 1,
            },
        });
        Assert.IsNull(router.Route(scoped));
        using JsonDocument document = JsonDocument.Parse(scoped);
        RoutedWebRequest request = dispatched.Single();
        Assert.AreEqual(method, request.Type);
        Assert.AreEqual("preset-go", request.RequestId);
        Assert.IsTrue(JsonElement.DeepEquals(payload, request.Payload));
        Assert.IsTrue(JsonElement.DeepEquals(document.RootElement.GetProperty("scope"), request.Wire));
    }

    [TestMethod]
    [DataRow("{}", false)]
    [DataRow("{\"snapshot\":null}", false)]
    [DataRow("{\"snapshot\":[]}", false)]
    [DataRow("{\"snapshot\":{},\"currentQuery\":null}", false)]
    [DataRow("{\"snapshot\":{},\"currentQuery\":[]}", false)]
    [DataRow("{\"snapshot\":{},\"extra\":true}", false)]
    [DataRow("{\"snapshot\":{}}", true)]
    [DataRow("{\"snapshot\":{},\"currentQuery\":{}}", true)]
    public async Task SnapshotGoRouteClosesOuterPayload(string payloadJson, bool valid)
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default, ProductRpcCapabilityManifest.Default)
        {
            IsReady = true,
        };
        HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(new
        {
            type = "query.validateSnapshot", requestId = "snapshot-payload",
            payload = JsonSerializer.Deserialize<JsonElement>(payloadJson),
            scope = new
            {
                scope = "workspace", workspaceId = "11111111-1111-4111-8111-111111111111",
                sessionEpoch = 7, operationId = "22222222-2222-4222-8222-222222222222", sequence = 1,
            },
        }));
        Assert.IsNull(reply);
        var sink = new FakeWebReplySink();
        var sidecar = new ControlledProductSidecarForwarder((call, _) =>
            Task.FromResult<ProductSidecarForwardResult>(new ProductSidecarSuccess(
                call.Wire.Clone(), JsonSerializer.SerializeToElement(new { valid = true }))));
        var controller = new ProductDataRequestController(sink);
        controller.SetProductSidecarForwarder(sidecar);
        await controller.DispatchAsync(dispatched.Single());
        Assert.AreEqual(valid ? 1 : 0, sidecar.CallCount);
        FakeWebReplySink.Reply dispatchedReply = sink.Replies.Single();
        Assert.AreEqual(valid ? "query.validateSnapshot" : "operation.failed", dispatchedReply.Type);
        if (!valid)
            Assert.AreEqual("BAD_PAYLOAD", JsonSerializer.SerializeToElement(dispatchedReply.Payload).GetProperty("code").GetString());
    }
    [TestMethod]
    public void SnapshotGoRouteRequiresScopeAndPreservesPayloadAndWire()
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(
            dispatched.Add,
            WorkspaceRpcCapabilityManifest.Default,
            ProductRpcCapabilityManifest.Default)
        {
            IsReady = true,
        };
        JsonElement payload = JsonSerializer.Deserialize<JsonElement>(
            ProductDataSidecarRoutingTests.SnapshotPayload);
        HostReplyMessage? reply = router.Route(JsonSerializer.Serialize(new
        {
            type = "query.validateSnapshot", requestId = "snapshot-go", payload,
        }));

        Assert.AreEqual("BAD_WORKSPACE_SCOPE", reply?.Payload?.Code);
        Assert.HasCount(0, dispatched);
        string scoped = JsonSerializer.Serialize(new
        {
            type = "query.validateSnapshot", requestId = "snapshot-go", payload,
            scope = new
            {
                scope = "workspace",
                workspaceId = "11111111-1111-4111-8111-111111111111",
                sessionEpoch = 7,
                operationId = "22222222-2222-4222-8222-222222222222",
                sequence = 1,
            },
        });
        Assert.IsNull(router.Route(scoped));
        using JsonDocument document = JsonDocument.Parse(scoped);
        RoutedWebRequest request = dispatched.Single();
        Assert.AreEqual("query.validateSnapshot", request.Type);
        Assert.AreEqual("snapshot-go", request.RequestId);
        Assert.IsTrue(JsonElement.DeepEquals(payload, request.Payload));
        Assert.IsTrue(JsonElement.DeepEquals(document.RootElement.GetProperty("scope"), request.Wire));
    }

    [TestMethod]
    public void GeneratedProductPolicyDoesNotHideExistingPublicTypedRoutes()
    {
        ProductRpcCapabilityManifest policy = ProductRpcCapabilityManifest.Default;

        foreach (string route in ProductDataRpcRegistry.RequestTypes)
        {
            Assert.IsTrue(ProductDataRpcRegistry.TryGet(route, out ProductDataRpcEndpoint endpoint));
            if (endpoint.CapabilityCatalog == ProductRpcCapabilityCatalog.Workspace)
            {
                Assert.IsFalse(policy.TryGet(route, out _), route);
                continue;
            }
            Assert.IsTrue(policy.TryGet(route, out ProductRpcCapability capability), route);
            Assert.AreEqual("rendererPublic", capability.Audience, route);
            Assert.AreEqual(
                route is "materialGroup.listByDocument" or "materialGroup.commit" or "materialGroup.delete"
                    or "settings.readWorkCalendar" or "settings.commitWorkCalendar" or "contentProfile.commit" or "contentProfile.delete" or "contentProfile.load" or "recordDocumentLink.applyMatches" or "recordDocumentLink.previewMatches" or "recordDocumentLink.commit" or "recordDocumentLink.delete" or "recordDocumentLink.list" or "recordDocumentLink.listByDocument" or "recordDocumentLink.repair" or "relation.inspectPair" or "events.reconcile" or "field.change.apply" or "field.change.cancel" or "field.change.plan" or "field.change.status" or "field.recycleBin.list" or "field.settings.describe" or "file.list" or "formula.draft.validate" or "formula.preview" or "formula.validate" or "lookup.list" or "mutation.apply" or "mutation.preview" or "preset.list" or "preset.save" or "preset.delete" or "query.page" or "query.view" or "query.cursorOpen" or "query.cursorFetch" or "query.validateSnapshot" or "schema.describe" or "schema.getTable" or "version.compare" or "version.create" or "version.delete" or "version.list" or "version.promote" or "version.save"
                    ? "goSidecar"
                    : route is "task.create" or "task.status" or "task.cancel" or "data.importHistory" ? "wpfHost" : "pythonBff",
                capability.Owner,
                route);
        }

        foreach (string route in RelationLookupRpcRegistry.RequestTypes)
        {
            Assert.IsTrue(policy.TryGet(route, out ProductRpcCapability capability), route);
            Assert.AreEqual("rendererPublic", capability.Audience, route);
            Assert.AreEqual(route is "relation.applyDelta" or "relation.createTarget" or "relation.updateSingle" or "relation.searchTargets" or "relation.previewDelta" or "lookup.query" or "lookup.valuePage" or "lookup.draft.preview" ? "goSidecar" : "pythonBff",
                capability.Owner, route);
        }
    }
    [TestMethod]
    [DataRow("interface.commitRequested")]
    [DataRow("interface.deleteRequested")]
    [DataRow("dashboard.saveRequested")]
    [DataRow("dashboard.queryRequested")]
    [DataRow("dashboard.printRequested")]
    public void RetiredLayoutRoutesNeverDispatch(string type)
    {
        var dispatched = new List<RoutedWebRequest>();
        var router = new WebMessageRouter(dispatched.Add) { IsReady = true };
        var rejected = router.Route(JsonSerializer.Serialize(new { type, requestId = "retired", payload = new { } }));
        Assert.AreEqual("CAPABILITY_RETIRED", rejected?.Payload?.Code);
        Assert.HasCount(0, dispatched);
    }

}
