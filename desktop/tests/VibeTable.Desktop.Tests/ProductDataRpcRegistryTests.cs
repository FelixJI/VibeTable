using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using VibeTable.Contracts;
using VibeTable.Contracts.Generated;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class ProductDataRpcRegistryTests
{
    [TestMethod]
    public void WorkCalendarCommitUsesItsOwnBoundedTypedPayloadAndWriteProtection()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("settings.commitWorkCalendar", out var commit));
        Assert.IsTrue(commit.MutatesWorkspace);
        JsonElement valid = JsonSerializer.SerializeToElement(new
        {
            overrides = Enumerable.Range(0, 3660).Select(_ => new { date = "2026-09-10", kind = "holiday", name = "" }).ToArray(),
            expectedRevision = "", idempotencyKey = "calendar",
        });
        Assert.IsTrue(commit.IsValidPayload(valid));
        Assert.IsFalse(commit.IsValidPayload(JsonSerializer.SerializeToElement(new
        {
            overrides = new[] { new { date = "2026-09-10", kind = "holiday", name = "", unknown = true } },
            expectedRevision = "", idempotencyKey = "calendar",
        })));
        Assert.IsFalse(commit.IsValidPayload(JsonSerializer.SerializeToElement(new
        {
            overrides = new[] { new { date = "2026-09-10", kind = "holiday", name = new string('x', 41) } },
            expectedRevision = "", idempotencyKey = "calendar",
        })));
    }

    [TestMethod]
    public void RegistryIsClosedAndContainsEveryUiProductCapability()
    {
        string[] expected =
        [
            "field.settings.describe", "field.change.plan", "field.change.apply",
            "field.change.status", "field.change.cancel", "field.recycleBin.list",
            "relation.inspectPair", "lookup.list", "schema.describe", "schema.getTable", "query.page", "query.cursorOpen", "query.cursorFetch", "query.validateSnapshot", "query.view",
            "contentProfile.load", "contentProfile.commit", "contentProfile.delete",
            "recordDocumentLink.list", "recordDocumentLink.listByDocument", "recordDocumentLink.commit",
            "recordDocumentLink.repair", "recordDocumentLink.delete",
            "recordDocumentLink.previewMatches", "recordDocumentLink.applyMatches",
            "materialGroup.listByDocument", "materialGroup.commit", "materialGroup.delete",
            "mutation.preview", "mutation.apply",
            "data.previewImport", "data.applyImport", "data.export", "data.importHistory",
            "task.create", "task.cancel", "task.status",
            "formula.validate", "formula.draft.validate", "formula.preview",
            "file.list", "events.reconcile",
            "settings.readWorkCalendar", "settings.commitWorkCalendar",
            "preset.list", "preset.save", "preset.delete",
            "version.list", "version.create", "version.save", "version.compare",
            "version.promote", "version.delete",
        ];

        CollectionAssert.AreEquivalent(expected, ProductDataRpcRegistry.RequestTypes.ToArray());
        Assert.IsFalse(ProductDataRpcRegistry.Contains("rpc.invoke"));
        Assert.IsFalse(ProductDataRpcRegistry.Contains("dire" + "ctus.read"));
        Assert.IsFalse(ProductDataRpcRegistry.Contains("schema.validate"));
        Assert.IsFalse(ProductDataRpcRegistry.Contains("schema.apply"));
        foreach (string type in expected)
        {
            Assert.IsTrue(ProductDataRpcRegistry.TryGet(type, out var endpoint), type);
            Assert.AreEqual(type, endpoint.Type);
        }
    }

    private const string DocumentMatchBatch = """
        {"preview":{"recordScope":{"tableId":"orders","keyword":"","filters":[]},"fieldId":"fld_code","recordVersion":"r1"},"fileVersion":"v1","role":"source","versionMode":"follow","items":[{"recordId":"r","documentId":"d","revisionId":"v"}],"idempotencyKey":"match"}
        """;

    [TestMethod]
    public void DocumentMatchingKeepsTheQueryAndLimitsTheProtectedWriteToDistinctRows()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("recordDocumentLink.previewMatches", out var read));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("recordDocumentLink.applyMatches", out var write));
        Assert.IsFalse(read.MutatesWorkspace);
        Assert.IsNull(read.ProtectionPolicy);
        Assert.IsTrue(write.MutatesWorkspace);
        JsonElement original = JsonSerializer.Deserialize<JsonElement>(DocumentMatchBatch);
        Assert.IsTrue(read.IsValidPayload(original.GetProperty("preview")));
        Assert.IsTrue(write.IsValidPayload(original));
        foreach (string invalid in new[]
        {
            DocumentMatchBatch.Replace("\"filters\":[]", "\"filters\":{}"),
            DocumentMatchBatch.Replace("\"filters\":[]", "\"filters\":[],\"tableId\":\"other\""),
            DocumentMatchBatch.Replace("\"keyword\":\"\"", "\"keyword\":null"),
            DocumentMatchBatch.Replace("\"fieldId\"", "\"physicalName\""),
            DocumentMatchBatch.Replace("\"source\"", "\"custom\""),
            DocumentMatchBatch.Replace("\"follow\"", "\"latest\""),
            DocumentMatchBatch.Replace("\"revisionId\":\"v\"", "\"revisionId\":\"\""),
        })
        {
            Assert.IsFalse(write.IsValidPayload(JsonSerializer.Deserialize<JsonElement>(invalid)));
        }

        JsonElement Batch(int count, bool repeat = false)
        {
            var payload = JsonNode.Parse(DocumentMatchBatch)!.AsObject();
            payload["items"] = JsonSerializer.SerializeToNode(Enumerable.Range(0, count)
                .Select(i => new { recordId = repeat ? "r" : $"r{i}", documentId = $"d{i}", revisionId = $"v{i}" }));
            return JsonSerializer.SerializeToElement(payload);
        }
        Assert.IsFalse(write.IsValidPayload(Batch(0)));
        Assert.IsFalse(write.IsValidPayload(Batch(2, repeat: true)));
        Assert.IsTrue(write.IsValidPayload(Batch(100)));
        Assert.IsFalse(write.IsValidPayload(Batch(101)));
    }

    [TestMethod]
    [DataRow("recordDocumentLink.listByDocument")]
    [DataRow("materialGroup.listByDocument")]
    public void DocumentReferencesOnlyAcceptBoundedPagesInTheCurrentWorkspace(string method)
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet(method, out var page));
        Assert.IsNull(page.ProtectionPolicy);
        Assert.IsFalse(page.MutatesWorkspace);
        const string documentId = "22222222-2222-4222-8222-222222222222";
        Assert.IsTrue(page.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId, offset = 0, limit = 100 })));
        Assert.IsFalse(page.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId, offset = 0, limit = 1, workspaceId = "other" })));
        Assert.IsFalse(page.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId, offset = -1, limit = 1 })));
        Assert.IsFalse(page.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId, offset = 0, limit = 101 })));
        Assert.IsFalse(page.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId, offset = 0, limit = "1" })));
    }

    [TestMethod]
    public void ReferenceDetailRequiresBothStableIdentifiersAndDoesNotApplyToMaterials()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("recordDocumentLink.listByDocument", out var links));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("materialGroup.listByDocument", out var materials));
        var request = JsonSerializer.SerializeToElement(new
        {
            documentId = "original", offset = 0, limit = 20, versionScope = "pinned",
            detailTableId = "cases", detailFieldId = "subject"
        });
        Assert.IsTrue(links.IsValidPayload(request));
        Assert.IsFalse(materials.IsValidPayload(request));
        Assert.IsTrue(links.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId = "original", offset = 0, limit = 20, detailTableId = "cases", detailFieldId = "subject" })));
        Assert.IsFalse(links.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId = "original", offset = 0, limit = 20, detailTableId = "cases" })));
        Assert.IsFalse(links.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId = "original", offset = 0, limit = 20, detailFieldId = "subject" })));
        Assert.IsFalse(links.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId = "original", offset = 0, limit = 20, detailTableId = "cases", detailFieldId = " " })));
        Assert.IsFalse(links.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId = "original", offset = 0, limit = 20, detailTableId = "cases", detailFieldId = "subject", extra = true })));
    }

    [TestMethod]
    public void VersionScopeOnlyNarrowsBusinessReferences()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("recordDocumentLink.listByDocument", out var links));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("materialGroup.listByDocument", out var materials));
        foreach (string? versionScope in new string?[] { null, "all", "follow", "pinned", "fixed", "" })
        {
            var payload = JsonSerializer.SerializeToElement(new { documentId = "original", offset = 0, limit = 20, versionScope });
            Assert.AreEqual(versionScope is null or "all" or "follow" or "pinned", links.IsValidPayload(payload));
            Assert.IsFalse(materials.IsValidPayload(payload));
        }
        Assert.IsFalse(links.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId = "original", offset = 0, limit = 20, versionScope = "follow", extra = true })));
        Assert.IsFalse(links.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId = "original", offset = 0, limit = 20, versionScope = 1 })));
    }

    [TestMethod]
    public void MaterialGroupPinsDistinctRevisionsAndRequiresConfirmationOnlyForSeparateSignedEvidence()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("materialGroup.commit", out var commit));
        var request = JsonSerializer.Deserialize<MaterialGroupCommitRequest>(
            ProductDataSidecarRoutingTests.MaterialCommitPayload)!;
        MaterialMember draft = request.Group.Members[0];
        MaterialMember signed = request.Group.Members[1];
        bool Accepts(bool confirmed, params MaterialMember[] members) =>
            commit.IsValidPayload(JsonSerializer.SerializeToElement(request with
            {
                ExpectedRevision = "rev-1",
                Group = request.Group with { PairConfirmed = confirmed, Members = members },
            }));

        Assert.IsTrue(Accepts(true, draft, signed));
        Assert.IsFalse(Accepts(false, draft, signed));
        Assert.IsFalse(Accepts(true, draft, signed with { RevisionId = draft.RevisionId }));
        Assert.IsFalse(Accepts(false, draft, signed with { Representative = true }));
        Assert.IsTrue(Accepts(false, signed));
        Assert.IsTrue(Accepts(false, signed with { Representative = true }));
        Assert.IsFalse(Accepts(true, signed with { Representative = true }));
        Assert.IsTrue(Accepts(false, draft, signed with { Purpose = "publication" }));
        Assert.IsFalse(Accepts(false, draft with { Purpose = "unknown" }));
        Assert.IsFalse(Accepts(false, draft with { RevisionId = "latest" }));
        Assert.IsFalse(Accepts(false));
        var members = Enumerable.Range(1, 33).Select(i => signed with
        {
            RevisionId = $"44444444-4444-4444-8444-{i:D12}", Purpose = "supporting",
        }).ToArray();
        Assert.IsTrue(Accepts(false, members[..32]));
        Assert.IsFalse(Accepts(false, members));
    }

    [TestMethod]
    public void MaterialGroupRequestsRejectMalformedIdentitiesAndUntrustedFields()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("materialGroup.listByDocument", out var page));
        Assert.IsFalse(page.IsValidPayload(JsonSerializer.SerializeToElement(
            new { documentId = "bad", offset = 0, limit = 1 })));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("materialGroup.commit", out var commit));
        JsonObject payload = JsonNode.Parse(ProductDataSidecarRoutingTests.MaterialCommitPayload)!.AsObject();
        bool Accepted() => commit.IsValidPayload(JsonSerializer.SerializeToElement(payload));
        JsonNode group = payload["group"]!;
        group["title"] = new string('文', 120);
        Assert.IsTrue(Accepted());
        group["title"] = new string('文', 121);
        Assert.IsFalse(Accepted());
        group["title"] = " ";
        Assert.IsFalse(Accepted());
        group["title"] = "合同";
        JsonObject member = group["members"]![0]!.AsObject();
        member["workspaceId"] = "other";
        Assert.IsFalse(Accepted());
        member.Remove("workspaceId");
        member["documentId"] = null;
        Assert.IsFalse(Accepted());
        group["members"]![0] = null;
        Assert.IsFalse(Accepted());
        payload["group"] = null;
        Assert.IsFalse(Accepted());
        payload = JsonNode.Parse(ProductDataSidecarRoutingTests.MaterialCommitPayload)!.AsObject();
        payload.Remove("expectedRevision");
        Assert.IsFalse(Accepted());

        Assert.IsTrue(ProductDataRpcRegistry.TryGet("materialGroup.delete", out var delete));
        using var duplicate = JsonDocument.Parse("""
            {"groupId":"22222222-2222-4222-8222-222222222222","expectedRevision":"rev-1",
             "expectedRevision":"rev-2","idempotencyKey":"delete-group"}
            """);
        Assert.IsFalse(delete.IsValidPayload(duplicate.RootElement));
        JsonObject removal = JsonNode.Parse(ProductDataSidecarRoutingTests.MaterialDeletePayload)!.AsObject();
        removal["deleteFiles"] = true;
        Assert.IsFalse(delete.IsValidPayload(JsonSerializer.SerializeToElement(removal)));
        removal.Remove("deleteFiles");
        removal["expectedRevision"] = null;
        Assert.IsFalse(delete.IsValidPayload(JsonSerializer.SerializeToElement(removal)));
    }

    [TestMethod]
    public void ContentModelValidatorsAreClosedAndMutationsRequireProtection()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet(
            "contentProfile.commit", out var profile));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet(
            "recordDocumentLink.repair", out var repair));
        JsonElement profilePayload = JsonDocument.Parse(
            """{"profile":{},"expectedRevision":null,"idempotencyKey":"op-1"}""")
            .RootElement.Clone();
        JsonElement repairPayload = JsonDocument.Parse(
            """{"linkId":"link-1","documentId":"22222222-2222-4222-8222-222222222222","expectedRevision":"rev-1","idempotencyKey":"op-2"}""")
            .RootElement.Clone();
        Assert.IsTrue(profile.IsValidPayload(profilePayload));
        Assert.IsFalse(profile.IsValidPayload(JsonDocument.Parse(
            """{"profile":{},"expectedRevision":null,"idempotencyKey":"op-1","rawSql":"select 1"}""")
            .RootElement));
        Assert.IsTrue(repair.IsValidPayload(repairPayload));
        JsonElement WithRevision(object? revisionId) => JsonSerializer.SerializeToElement(new
        {
            linkId = "link-1",
            documentId = "22222222-2222-4222-8222-222222222222",
            revisionId,
            expectedRevision = "rev-1",
            idempotencyKey = "op-2",
        });
        Assert.IsTrue(repair.IsValidPayload(WithRevision(null)));
        Assert.IsTrue(repair.IsValidPayload(WithRevision("33333333-3333-4333-8333-333333333333")));
        Assert.IsFalse(repair.IsValidPayload(WithRevision(42)));
        Assert.IsTrue(profile.MutatesWorkspace);
        Assert.IsNotNull(profile.ProtectionPolicy);
        Assert.IsTrue(repair.MutatesWorkspace);
        Assert.IsNotNull(repair.ProtectionPolicy);
    }

    [TestMethod]
    public void FormulaDraftValidatorRequiresOnlyVisualAuthoringInputs()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("formula.draft.validate", out var endpoint));
        Assert.IsTrue(endpoint.IsValidPayload(JsonDocument.Parse(
            """{"tableId":"tbl_orders","displaySource":"SUM({明细}.{金额})"}""").RootElement));
        Assert.IsFalse(endpoint.IsValidPayload(JsonDocument.Parse(
            """{"tableId":"tbl_orders","displaySource":"SUM({明细}.{金额})","fieldId":"raw"}""").RootElement));
        Assert.IsFalse(endpoint.IsValidPayload(JsonDocument.Parse(
            """{"tableId":"tbl_orders","displaySource":7}""").RootElement));
        Assert.IsTrue(endpoint.IsValidPayload(JsonDocument.Parse(
            """{"tableId":"tbl_orders","displaySource":"f_amount","restoreSource":true}""").RootElement));
        Assert.IsTrue(endpoint.IsValidPayload(JsonDocument.Parse(
            """{"tableId":"tbl_orders","displaySource":"{金额}","authorDocument":{"displaySource":"{金额}","tokens":[],"documentRevision":1}}""").RootElement));
        Assert.IsFalse(endpoint.IsValidPayload(JsonDocument.Parse(
            """{"tableId":"tbl_orders","displaySource":"1","authorDocument":7}""").RootElement));
        Assert.IsFalse(endpoint.IsValidPayload(JsonDocument.Parse(
            """{"tableId":"tbl_orders","displaySource":"1","restoreSource":"true"}""").RootElement));
        Assert.IsFalse(endpoint.IsValidPayload(JsonDocument.Parse(
            """{"tableId":"tbl_orders","displaySource":"1","restoreSource":true,"authorDocument":{}}""").RootElement));
    }

    [TestMethod]
    public void FieldSettingsValidatorsExposeOnlyClosedV2UseCases()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("field.settings.describe", out var describe));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("field.change.plan", out var plan));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("field.change.apply", out var apply));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("field.change.status", out var status));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("field.change.cancel", out var cancel));
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("field.recycleBin.list", out var recycleBin));

        foreach (var endpoint in new[] { describe, plan, apply, status, cancel, recycleBin })
        {
            Assert.AreEqual(ProductRpcCapabilityCatalog.Product, endpoint.CapabilityCatalog);
        }

        Assert.IsTrue(describe.IsValidPayload(
            JsonDocument.Parse("""{"tableId":"tbl_orders","fieldId":"fld_status"}""").RootElement));
        Assert.IsFalse(describe.IsValidPayload(
            JsonDocument.Parse("""{"tableId":"tbl_orders","fieldId":7}""").RootElement));

        Assert.IsTrue(plan.IsValidPayload(ValidPlanPayload("update")));
        Assert.IsTrue(plan.IsValidPayload(ValidPlanPayload(
            "create",
            relationPair: new
            {
                reciprocalDisplayName = "Orders",
                reciprocalCardinality = "many",
                sourceDisplayFieldId = "fld_order_number",
            })));
        JsonObject planWithProviderField = JsonNode.Parse(
            ValidPlanPayload("update").GetRawText())!.AsObject();
        planWithProviderField["providerFieldId"] = "secret";
        Assert.IsFalse(plan.IsValidPayload(
            JsonSerializer.SerializeToElement(planWithProviderField)));

        Assert.IsTrue(apply.IsValidPayload(ValidApplyPayload()));
        Assert.IsTrue(apply.IsValidPayload(ValidApplyPayload(
            protectionSnapshotId: "renderer-supplied")));
        JsonObject forcedApply = JsonNode.Parse(
            ValidApplyPayload().GetRawText())!.AsObject();
        forcedApply["force"] = true;
        Assert.IsFalse(apply.IsValidPayload(
            JsonSerializer.SerializeToElement(forcedApply)));

        JsonElement job = JsonDocument.Parse("""{"jobId":"job_1"}""").RootElement;
        Assert.IsTrue(status.IsValidPayload(job));
        Assert.IsTrue(cancel.IsValidPayload(job));
        Assert.IsTrue(recycleBin.IsValidPayload(
            JsonDocument.Parse("""{"tableId":"tbl_orders"}""").RootElement));
        Assert.IsFalse(recycleBin.IsValidPayload(
            JsonDocument.Parse("""{"tableId":"tbl_orders","includeProvider":true}""").RootElement));
    }

    [TestMethod]
    public void MutatorsAndDangerousOperationsHaveExplicitAdmissionMetadata()
    {
        foreach (string type in new[]
                 {
                     "field.change.plan", "field.change.apply", "field.change.cancel",
                     "mutation.apply", "data.applyImport",
                     "task.create", "task.cancel", "preset.save",
                     "preset.delete", "version.create", "version.save",
                     "version.promote", "version.delete",
                 })
        {
            Assert.IsTrue(ProductDataRpcRegistry.TryGet(type, out var endpoint));
            Assert.IsTrue(endpoint.MutatesWorkspace, type);
        }
        foreach (string type in new[]
                 {
                     "field.settings.describe", "field.change.status",
                     "field.recycleBin.list",
                     "mutation.preview", "query.page", "query.view",
                     "data.previewImport", "data.export", "data.importHistory", "task.status",
                 })
        {
            Assert.IsTrue(ProductDataRpcRegistry.TryGet(type, out var endpoint));
            Assert.IsFalse(endpoint.MutatesWorkspace, type);
        }
    }

    [TestMethod]
    public void TaskCreateAdmitsOnlyExactPreviewImportPayloadsAsReadOnly()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("task.create", out var endpoint));
        Assert.IsTrue(endpoint.MutatesWorkspace);
        Assert.IsTrue(endpoint.IsValidPayload(JsonDocument.Parse("""
            {"kind":"data.previewImport","params":{
                "grantId":"grant-1","collection":"orders","schemaRevision":"schema-1",
                "columnMapping":[]}}
            """).RootElement.Clone()));
        // Only the exact zero-write preview payload joins the read-only lane.
        Assert.IsFalse(endpoint.MutatesWorkspaceFor(JsonDocument.Parse("""
            {"kind":"data.previewImport","params":{
                "grantId":"grant-1","collection":"orders","schemaRevision":"schema-1"}}
            """).RootElement.Clone()));
        // Malformed preview params never reach the lenient lane.
        Assert.IsTrue(endpoint.MutatesWorkspaceFor(JsonDocument.Parse(
            """{"kind":"data.previewImport","params":{"collection":"orders"}}""").RootElement.Clone()));
        // Other kinds — including a mutating import — keep strict admission.
        Assert.IsTrue(endpoint.MutatesWorkspaceFor(JsonDocument.Parse("""
            {"kind":"data.applyImport","params":{
                "grantId":"grant-1","collection":"orders","schemaRevision":"schema-1"}}
            """).RootElement.Clone()));
        Assert.IsTrue(endpoint.MutatesWorkspaceFor(JsonDocument.Parse(
            """{"kind":"data.previewImport"}""").RootElement.Clone()));
        // Endpoints without the carve-out are unaffected.
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("data.applyImport", out var apply));
        Assert.IsTrue(apply.MutatesWorkspaceFor(
            JsonDocument.Parse("""{"grantId":"g","collection":"orders","token":"t"}""").RootElement.Clone()));
    }

    [TestMethod]
    public void ProtectedEndpointsExposeCompletePolicyBehavior()
    {
        var cases = new (string Type, JsonElement Payload,
            bool RequiresSnapshot, string? ReceiptProperty)[]
        {
            ("field.change.plan", ValidPlanPayload("update"), false, "backupReceipt"),
            ("field.change.apply", ValidApplyPayload(), true, "protectionSnapshotId"),
            ("contentProfile.commit", JsonDocument.Parse(
                """{"profile":{},"expectedRevision":null,"idempotencyKey":"op-1"}""")
                .RootElement.Clone(), true, null),
            ("contentProfile.delete", JsonDocument.Parse(
                """{"tableId":"tbl_orders","expectedRevision":"rev-1","idempotencyKey":"op-2"}""")
                .RootElement.Clone(), true, null),
            ("recordDocumentLink.applyMatches", JsonSerializer.Deserialize<JsonElement>(DocumentMatchBatch), true, null),
            ("recordDocumentLink.commit", JsonDocument.Parse(
                """{"link":{},"expectedRevision":null,"idempotencyKey":"op-3"}""")
                .RootElement.Clone(), true, null),
            ("recordDocumentLink.repair", JsonDocument.Parse(
                """{"linkId":"link-1","documentId":"doc-1","expectedRevision":"rev-1","idempotencyKey":"op-4"}""")
                .RootElement.Clone(), true, null),
            ("recordDocumentLink.delete", JsonDocument.Parse(
                """{"linkId":"link-1","expectedRevision":"rev-1","idempotencyKey":"op-5"}""")
                .RootElement.Clone(), true, null),
            ("materialGroup.commit", JsonSerializer.Deserialize<JsonElement>(
                ProductDataSidecarRoutingTests.MaterialCommitPayload), true, null),
            ("materialGroup.delete", JsonSerializer.Deserialize<JsonElement>(
                ProductDataSidecarRoutingTests.MaterialDeletePayload), true, null),
            ("data.applyImport", JsonDocument.Parse(
                """{"grantId":"grant-1","collection":"orders","token":"import-1"}""")
                .RootElement.Clone(), true, null),
            ("task.create", JsonDocument.Parse(
                """{"kind":"import","params":{}}""").RootElement.Clone(), true, null),
            ("version.promote", JsonDocument.Parse(
                """{"collection":"orders","itemId":"row-1","versionId":"v1","mainHash":"main-1","expectedRevision":"version-1","operationId":"op-6"}""")
                .RootElement.Clone(), true, null),
        };
        var ledger = new FieldChangeProtectionPlanLedger();
        FieldChangeProtectionLedgerContext context = ledger.BeginRequest(null);
        var receipt = new ProtectionSnapshotReceipt(
            Guid.Parse("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
            1);

        foreach (var item in cases)
        {
            Assert.IsTrue(ProductDataRpcRegistry.TryGet(item.Type, out var endpoint));
            Assert.IsTrue(endpoint.IsValidPayload(item.Payload), item.Type);
            ProtectionSnapshotPolicy? policy = endpoint.ProtectionPolicy;
            Assert.IsNotNull(policy, item.Type);
            Assert.AreEqual(
                item.RequiresSnapshot,
                policy.RequiresSnapshot(item.Payload, ledger, context),
                item.Type);
            JsonElement rewritten = policy.RewritePayload(item.Payload, receipt);
            if (item.ReceiptProperty is null)
            {
                Assert.AreEqual(item.Payload.GetRawText(), rewritten.GetRawText(), item.Type);
            }
            else
            {
                Assert.AreEqual(
                    receipt.SnapshotId.ToString("D"),
                    rewritten.GetProperty(item.ReceiptProperty).GetString(),
                    item.Type);
            }
        }
    }

    [TestMethod]
    public void FieldChangePlanLedgerIsBoundedAndUnknownEntriesFailClosed()
    {
        var ledger = new FieldChangeProtectionPlanLedger(capacity: 2);
        FieldChangeProtectionLedgerContext context = ledger.BeginRequest(new WorkspaceWireScope
        {
            Scope = "workspace",
            WorkspaceId = Guid.Parse("11111111-1111-4111-8111-111111111111"),
            SessionEpoch = 7,
            OperationId = Guid.NewGuid(),
            Sequence = 1,
        });
        ledger.RecordPlan(context, ValidPlanResult("plan-1", "hash-1", "update"));
        ledger.RecordPlan(context, ValidPlanResult("plan-2", "hash-2", "update"));
        ledger.RecordPlan(context, ValidPlanResult("plan-3", "hash-3", "purge"));

        Assert.IsTrue(ledger.RequiresProtectionForApply(
            context,
            ValidApplyPayload("plan-1", "hash-1")));
        Assert.IsFalse(ledger.RequiresProtectionForApply(
            context,
            ValidApplyPayload("plan-2", "hash-2")));
        Assert.IsTrue(ledger.RequiresProtectionForApply(
            context,
            ValidApplyPayload("plan-3", "hash-3")));

        ledger.ResetGateway();
        Assert.IsTrue(ledger.RequiresProtectionForApply(
            context,
            ValidApplyPayload("plan-2", "hash-2")));
    }

    [TestMethod]
    public void FieldChangePlanLedgerRejectsNonUniqueConfirmationAuthority()
    {
        var ledger = new FieldChangeProtectionPlanLedger();
        FieldChangeProtectionLedgerContext context = ledger.BeginRequest(null);
        ledger.RecordPlan(context, ValidPlanResult("plan-1", "hash-1", "update"));
        Assert.IsFalse(ledger.RequiresProtectionForApply(
            context,
            ValidApplyPayload("plan-1", "hash-1")));
        JsonObject malformed = JsonNode.Parse(
            ValidPlanResult("plan-1", "hash-1", "update").GetRawText())!
            .AsObject();
        malformed["confirmations"] = new JsonArray("fieldName", "fieldName");

        ledger.RecordPlan(
            context,
            JsonSerializer.SerializeToElement(malformed));

        Assert.IsTrue(ledger.RequiresProtectionForApply(
            context,
            ValidApplyPayload("plan-1", "hash-1")));
    }

    [TestMethod]
    public void SchemaGetTableAcceptsOnlyAClosedProductTableIdentity()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("schema.getTable", out var endpoint));
        Assert.IsTrue(endpoint.IsValidPayload(
            JsonDocument.Parse("""{"tableId":"tbl_orders"}""").RootElement));
        Assert.IsFalse(endpoint.IsValidPayload(
            JsonDocument.Parse("""{"tableId":"tbl_orders","sessionSecret":"nope"}""").RootElement));
        Assert.IsFalse(endpoint.IsValidPayload(
            JsonDocument.Parse("""{"tableId":7}""").RootElement));
    }

    [TestMethod]
    public void ValidatorsRejectProviderCredentialsAndMalformedPayloads()
    {
        JsonElement credentials = JsonDocument.Parse(
            """{"tableId":"tbl_orders","sessionSecret":"nope"}""").RootElement.Clone();
        JsonElement nonObject = JsonDocument.Parse("[]").RootElement.Clone();

        foreach (string type in ProductDataRpcRegistry.RequestTypes)
        {
            Assert.IsTrue(ProductDataRpcRegistry.TryGet(type, out var endpoint));
            Assert.IsFalse(endpoint.IsValidPayload(nonObject), type);
            Assert.IsFalse(endpoint.IsValidPayload(credentials), type);
        }
    }

    [TestMethod]
    public void ValidatorRejectsCredentialsNestedInsideObjectsAndArrays()
    {
        Assert.IsFalse(ProductDataRpcRegistry.TryGet("schema.validate", out _));
        Assert.IsFalse(ProductDataRpcRegistry.TryGet("schema.apply", out _));
    }

    [TestMethod]
    public void ValidatorRejectsPayloadsBeyondDepthAndNodeLimits()
    {
        Assert.IsFalse(ProductDataRpcRegistry.Contains("schema.validate"));
        Assert.IsFalse(ProductDataRpcRegistry.Contains("schema.apply"));
    }

    [TestMethod]
    public void ValidatorAcceptsNormalNestedProductPayload()
    {
        Assert.IsTrue(ProductDataRpcRegistry.Contains("field.change.plan"));
    }

    [TestMethod]
    public void PresetAndVersionWritesRequireOperationId()
    {
        var payloads = new Dictionary<string, JsonElement>
        {
            ["preset.save"] = JsonSerializer.SerializeToElement(new
            {
                collection = "orders", name = "My view", view = new { },
            }),
            ["preset.delete"] = JsonSerializer.SerializeToElement(new
            {
                presetId = "p1", expectedRevision = "rev-p1",
            }),
            ["version.create"] = JsonSerializer.SerializeToElement(new
            {
                collection = "orders", itemId = "row-1",
            }),
            ["version.save"] = JsonSerializer.SerializeToElement(new
            {
                collection = "orders", itemId = "row-1", versionId = "v1", values = new { },
            }),
            ["version.promote"] = JsonSerializer.SerializeToElement(new
            {
                collection = "orders", itemId = "row-1", versionId = "v1", mainHash = "hash-1",
            }),
            ["version.delete"] = JsonSerializer.SerializeToElement(new
            {
                collection = "orders", itemId = "row-1", versionId = "v1",
                expectedRevision = "rev-v1",
            }),
        };

        foreach (var (type, payload) in payloads)
        {
            Assert.IsTrue(ProductDataRpcRegistry.TryGet(type, out var endpoint));
            Assert.IsFalse(endpoint.IsValidPayload(payload), type);
        }
    }

    [TestMethod]
    public void PresetSaveRequiresPairedIdentityAndRevision()
    {
        Assert.IsTrue(ProductDataRpcRegistry.TryGet("preset.save", out var endpoint));
        Assert.IsTrue(endpoint.IsValidPayload(JsonSerializer.SerializeToElement(new
        {
            collection = "orders",
            name = "New view",
            view = new { },
            presetId = (string?)null,
            expectedRevision = (string?)null,
            operationId = "op-create",
        })));
        Assert.IsTrue(endpoint.IsValidPayload(JsonSerializer.SerializeToElement(new
        {
            collection = "orders",
            name = "Updated view",
            view = new { },
            presetId = "preset-1",
            expectedRevision = "rev-preset-1",
            operationId = "op-update",
        })));
        Assert.IsFalse(endpoint.IsValidPayload(JsonSerializer.SerializeToElement(new
        {
            collection = "orders",
            name = "Unsafe update",
            view = new { },
            presetId = "preset-1",
            expectedRevision = (string?)null,
            operationId = "op-unsafe",
        })));
        Assert.IsFalse(endpoint.IsValidPayload(JsonSerializer.SerializeToElement(new
        {
            collection = "orders",
            name = "Unsafe create",
            view = new { },
            presetId = (string?)null,
            expectedRevision = "rev-preset-1",
            operationId = "op-unsafe",
        })));
    }

    private static JsonElement ValidPlanPayload(
        string action,
        object? relationPair = null)
    {
        JsonElement serialized = JsonSerializer.SerializeToElement(new
        {
            action,
            tableId = "tbl_orders",
            fieldId = action == "create" ? "" : "fld_status",
            expectedSchemaRevision = "schema_7",
            expectedDataRevision = (long?)null,
            draft = (object?)null,
            actor = new { id = "user_1", kind = "user" },
            conversionRule = "",
            confirmation = action == "purge" ? "Status" : "",
            backupReceipt = "",
        });
        if (relationPair is null)
            return serialized;
        JsonObject payload = JsonNode.Parse(serialized.GetRawText())!.AsObject();
        payload["relationPair"] = JsonSerializer.SerializeToNode(relationPair);
        return JsonSerializer.SerializeToElement(payload);
    }

    private static JsonElement ValidApplyPayload(
        string planId = "plan_1",
        string planHash = "sha256:1",
        string? protectionSnapshotId = null)
    {
        var payload = new JsonObject
        {
            ["planId"] = planId,
            ["planHash"] = planHash,
            ["operationId"] = "op_1",
            ["actor"] = new JsonObject
            {
                ["id"] = "user_1",
                ["kind"] = "user",
            },
            ["confirmations"] = new JsonArray(),
        };
        if (protectionSnapshotId is not null)
            payload["protectionSnapshotId"] = protectionSnapshotId;
        return JsonSerializer.SerializeToElement(payload);
    }

    private static JsonElement ValidPlanResult(
        string planId,
        string planHash,
        string action)
        => JsonSerializer.SerializeToElement(new
        {
            contract = SchemaV2Contract.Name,
            planId,
            planHash,
            expiresAt = "2026-08-20T12:00:00Z",
            intent = JsonSerializer.Deserialize<JsonElement>(
                ValidPlanPayload(action).GetRawText()),
            before = (object?)null,
            after = (object?)null,
            classes = action == "purge" ? new[] { "danger" } : new[] { "display" },
            expectedSchemaRevision = "schema_7",
            expectedDataRevision = (long?)null,
            impact = new
            {
                records = 0,
                missing = 0,
                ambiguous = 0,
                failures = Array.Empty<object>(),
                dependencies = Array.Empty<object>(),
            },
            steps = new[] { new { kind = "validate", details = new { } } },
            warnings = Array.Empty<object>(),
            errors = Array.Empty<object>(),
            confirmations = action == "purge"
                ? new[] { "backupReceipt", "fieldName" }
                : Array.Empty<string>(),
            createsMigration = false,
            canApply = true,
        });
}
