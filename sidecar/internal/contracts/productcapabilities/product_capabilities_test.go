package productcapabilities

import "testing"

func TestGeneratedCurrentOwnerCatalogKeepsMigratedOwners(t *testing.T) {
	for _, method := range []string{"file.list", "history.read", "lookup.list", "query.readRows", "schema.describe"} {
		if HasCurrentOwnerRPCMethod(PythonBff, method) {
			t.Fatalf("%s must not remain on pythonBff after its Go migration", method)
		}
		if !HasCurrentOwnerRPCMethod(GoSidecar, method) {
			t.Fatalf("%s must route through goSidecar", method)
		}
	}
	if HasCurrentOwnerRPCMethod(PythonBff, "events.reconcile") {
		t.Fatal("events.reconcile must not remain on pythonBff after L4")
	}
	if !HasCurrentOwnerRPCMethod(GoSidecar, "events.reconcile") {
		t.Fatal("L4 must route events.reconcile through goSidecar")
	}
	if HasCurrentOwnerRPCMethod(PythonBff, "schema.getTable") {
		t.Fatal("schema.getTable must not remain on pythonBff after L3A")
	}
	if !HasCurrentOwnerRPCMethod(GoSidecar, "schema.getTable") {
		t.Fatal("L3A must route schema.getTable through goSidecar")
	}
	for _, method := range []string{"command.list", "command.run", "shortcut.delete", "shortcut.launch", "shortcut.list", "shortcut.save", "gridState.get", "gridState.save", "settings.readDevice", "settings.saveDevice"} {
		if HasCurrentOwnerRPCMethod(PythonBff, method) {
			t.Fatalf("%s must not remain on pythonBff after L6", method)
		}
		if !HasCurrentOwnerRPCMethod(WpfHost, method) {
			t.Fatalf("L6 must route %s through wpfHost", method)
		}
	}
	for _, topic := range []string{"data.changed", "realtime.recovered"} {
		if !HasCurrentOwnerEventTopic(GoSidecar, topic) || HasCurrentOwnerEventTopic(PythonBff, topic) {
			t.Fatalf("%s must route through goSidecar after L4", topic)
		}
	}
	if !HasCurrentOwnerEventTopic(WpfHost, "task.changed") || HasCurrentOwnerEventTopic(PythonBff, "task.changed") {
		t.Fatal("task.changed renderer envelope must belong to wpfHost after L4")
	}
}

func TestGeneratedRPCDescriptorsKeepCanonicalPolicyAndReturnCopies(t *testing.T) {
	descriptors := RPCDescriptors()
	if len(descriptors) != 129 {
		t.Fatalf("RPCDescriptors length = %d, want 129", len(descriptors))
	}
	if descriptors[0].Method != "command.list" ||
		descriptors[len(descriptors)-1].Method != "version.save" {
		t.Fatalf("RPCDescriptors are not in canonical order: %#v", descriptors)
	}

	var settings RPCDescriptor
	for _, descriptor := range descriptors {
		if descriptor.Method == "field.settings.describe" {
			settings = descriptor
		}
	}
	if settings != (RPCDescriptor{
		Method: "field.settings.describe", Scope: WorkspaceScope, Audience: RendererPublic,
		CapabilityID: "schema.query", Owner: GoSidecar, Effect: ReadEffect,
	}) {
		t.Fatalf("field.settings.describe descriptor = %#v", settings)
	}

	var schema RPCDescriptor
	for _, descriptor := range descriptors {
		if descriptor.Method == "schema.getTable" {
			schema = descriptor
			break
		}
	}
	if schema != (RPCDescriptor{
		Method:       "schema.getTable",
		Scope:        WorkspaceScope,
		Audience:     RendererPublic,
		CapabilityID: "schema.query",
		Owner:        GoSidecar,
		Effect:       ReadEffect,
	}) {
		t.Fatalf("schema.getTable descriptor = %#v", schema)
	}
	contentMethods := map[string]Effect{
		"contentProfile.commit": WriteEffect, "contentProfile.delete": WriteEffect, "contentProfile.load": ReadEffect,
		"materialGroup.commit": WriteEffect, "materialGroup.delete": WriteEffect, "materialGroup.listByDocument": ReadEffect,
		"recordDocumentLink.commit": WriteEffect, "recordDocumentLink.delete": WriteEffect, "recordDocumentLink.list": ReadEffect,
		"recordDocumentLink.applyMatches": WriteEffect, "recordDocumentLink.previewMatches": ReadEffect,
		"recordDocumentLink.listByDocument": ReadEffect, "recordDocumentLink.repair": WriteEffect,
	}
	allGo := CurrentOwnerRPCDescriptors(GoSidecar)
	if len(allGo) != 86 {
		t.Fatalf("goSidecar count = %d", len(allGo))
	}
	schemaMethods := map[string]Effect{
		"schema.table.create": WriteEffect, "schema.delete": WriteEffect,
		"field.change.plan": WriteEffect, "field.change.apply": WriteEffect,
		"field.change.cancel": WriteEffect, "field.change.status": ReadEffect,
		"field.recycleBin.list": ReadEffect,
	}
	relationMethods := map[string]bool{"relation.applyDelta": true, "relation.createTarget": true, "relation.updateSingle": true}
	versionMethods := map[string]Effect{"version.compare": ReadEffect, "version.create": WriteEffect, "version.delete": WriteEffect, "version.list": ReadEffect, "version.promote": WriteEffect, "version.save": WriteEffect}
	protectionEffects := map[string]Effect{"plugin.fieldProtection.describe": ReadEffect, "plugin.fieldProtection.enable": WriteEffect, "plugin.fieldProtection.list": ReadEffect, "plugin.fieldProtection.release": WriteEffect}
	otherGo := []RPCDescriptor{}
	for _, descriptor := range allGo {
		if descriptor.Method == "pluginPreservation.snapshot" {
			if descriptor != (RPCDescriptor{Method: "pluginPreservation.snapshot", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "plugin.preservation", Owner: GoSidecar, Effect: ReadEffect}) {
				t.Fatalf("preservation descriptor = %#v", descriptor)
			}
			continue
		}
		if effect, found := protectionEffects[descriptor.Method]; found {
			if descriptor != (RPCDescriptor{Method: descriptor.Method, Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "plugin.protection", Owner: GoSidecar, Effect: effect}) {
				t.Fatalf("field protection descriptor = %#v", descriptor)
			}
			delete(protectionEffects, descriptor.Method)
			continue
		}
		if effect, found := versionMethods[descriptor.Method]; found {
			if descriptor != (RPCDescriptor{Method: descriptor.Method, Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "insights", Owner: GoSidecar, Effect: effect}) {
				t.Fatalf("version descriptor = %#v", descriptor)
			}
			delete(versionMethods, descriptor.Method)
			continue
		}

		if relationMethods[descriptor.Method] {
			if descriptor != (RPCDescriptor{Method: descriptor.Method, Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "relation.lookup", Owner: GoSidecar, Effect: WriteEffect}) {
				t.Fatalf("relation write descriptor = %#v", descriptor)
			}
			delete(relationMethods, descriptor.Method)
			continue
		}
		if effect, migrated := schemaMethods[descriptor.Method]; migrated {
			capability := "schema.definition"
			if effect == ReadEffect {
				capability = "schema.query"
			}
			if descriptor.Owner != GoSidecar || descriptor.Scope != WorkspaceScope || descriptor.Audience != RendererPublic || descriptor.CapabilityID != capability || descriptor.Effect != effect {
				t.Fatalf("schema/field descriptor = %#v", descriptor)
			}
			delete(schemaMethods, descriptor.Method)
			continue
		}
		effect, content := contentMethods[descriptor.Method]
		if !content {
			otherGo = append(otherGo, descriptor)
			continue
		}
		delete(contentMethods, descriptor.Method)
		if descriptor.Owner != GoSidecar || descriptor.Scope != WorkspaceScope || descriptor.Audience != RendererPublic || descriptor.CapabilityID != "content.model" || descriptor.Effect != effect {
			t.Fatalf("content descriptor = %#v", descriptor)
		}
	}
	if len(contentMethods) != 0 {
		t.Fatalf("missing content descriptors: %v", contentMethods)
	}
	if len(versionMethods) != 0 {
		t.Fatalf("missing versions: %v", versionMethods)
	}
	if len(protectionEffects) != 0 {
		t.Fatalf("missing field protection descriptors: %v", protectionEffects)
	}
	if len(relationMethods) != 0 {
		t.Fatalf("missing relation writes: %v", relationMethods)
	}
	if len(schemaMethods) != 0 {
		t.Fatalf("missing migrated descriptors: %v", schemaMethods)
	}
	if got := otherGo; len(got) != 52 ||
		got[0].Method != "events.reconcile" || got[1] != settings || got[2].Method != "file.list" ||
		got[3] != (RPCDescriptor{Method: "formula.draft.validate", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "schema.formula", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[4] != (RPCDescriptor{Method: "formula.preview", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "schema.formula", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[5] != (RPCDescriptor{Method: "formula.validate", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "schema.formula", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[6] != (RPCDescriptor{Method: "history.applyRestore", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "history.restore", Owner: GoSidecar, Effect: WriteEffect}) || got[7] != (RPCDescriptor{Method: "history.previewRestore", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "history.restore", Owner: GoSidecar, Effect: ReadEffect}) || got[8] != (RPCDescriptor{
		Method: "history.read", Scope: WorkspaceScope, Audience: RendererPublic,
		CapabilityID: "history.restore", Owner: GoSidecar, Effect: ReadEffect,
	}) || got[9] != (RPCDescriptor{Method: "insights.dashboardQueryLimits", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "insights", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[10] != (RPCDescriptor{Method: "insights.deleteDashboardWorkspace", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "insights", Owner: GoSidecar, Effect: WriteEffect}) ||
		got[11] != (RPCDescriptor{Method: "insights.executeDashboardQuery", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "insights", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[12] != (RPCDescriptor{Method: "insights.listDashboards", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "insights", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[13] != (RPCDescriptor{Method: "insights.panelManifest", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "insights", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[14] != (RPCDescriptor{Method: "insights.readDashboardWorkspace", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "insights", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[15] != (RPCDescriptor{Method: "insights.saveDashboardDraft", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "insights", Owner: GoSidecar, Effect: WriteEffect}) ||
		got[16] != (RPCDescriptor{Method: "interface.commit", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "content.model", Owner: GoSidecar, Effect: WriteEffect}) || got[17] != (RPCDescriptor{Method: "interface.delete", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "content.model", Owner: GoSidecar, Effect: WriteEffect}) || got[18] != (RPCDescriptor{Method: "interface.list", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "content.model", Owner: GoSidecar, Effect: ReadEffect}) || got[19] != (RPCDescriptor{Method: "interface.load", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "content.model", Owner: GoSidecar, Effect: ReadEffect}) || got[20] != (RPCDescriptor{Method: "legacyLayout.snapshot", Scope: WorkspaceScope, Audience: HostOnly, CapabilityID: "legacy.preservation", Owner: GoSidecar, Effect: ReadEffect}) || got[21] != (RPCDescriptor{Method: "lookup.draft.preview", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "relation.lookup", Owner: GoSidecar, Effect: ReadEffect}) || got[22].Method != "lookup.list" || got[23] != (RPCDescriptor{Method: "lookup.query", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "relation.lookup", Owner: GoSidecar, Effect: ReadEffect}) || got[24] != (RPCDescriptor{Method: "lookup.valuePage", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "relation.lookup", Owner: GoSidecar, Effect: ReadEffect}) || got[25] != (RPCDescriptor{Method: "mutation.apply", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "data.mutation", Owner: GoSidecar, Effect: WriteEffect}) || got[26] != (RPCDescriptor{Method: "mutation.preview", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "data.mutation", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[27] != (RPCDescriptor{Method: "plugin.listAudit", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "plugin.lifecycle", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[28] != (RPCDescriptor{Method: "plugin.listAuditPage", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "plugin.lifecycle", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[29] != (RPCDescriptor{Method: "plugin.listCatalog", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "plugin.lifecycle", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[30] != (RPCDescriptor{Method: "plugin.listPendingCleanup", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "plugin.lifecycle", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[31] != (RPCDescriptor{Method: "plugin.setEnabled", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "plugin.lifecycle", Owner: GoSidecar, Effect: WriteEffect}) ||
		got[32].Method != "preset.delete" || got[33].Method != "preset.list" || got[34].Method != "preset.save" || got[35].Method != "query.cursorFetch" || got[36].Method != "query.cursorOpen" || got[37].Method != "query.page" || got[38].Method != "query.readRows" ||
		got[39].Method != "query.selectionOpen" || got[40] != (RPCDescriptor{Method: "query.validateSnapshot", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "schema.query", Owner: GoSidecar, Effect: ReadEffect}) || got[41].Method != "query.view" || got[42] != (RPCDescriptor{Method: "relation.inspectPair", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "relation.lookup", Owner: GoSidecar, Effect: ReadEffect}) || got[43] != (RPCDescriptor{Method: "relation.previewDelta", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "relation.lookup", Owner: GoSidecar, Effect: ReadEffect}) || got[44] != (RPCDescriptor{Method: "relation.searchTargets", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "relation.lookup", Owner: GoSidecar, Effect: ReadEffect}) || got[45].Method != "schema.describe" ||
		got[46].Method != "schema.getTable" || got[47].Method != "schema.list" ||
		got[48] != (RPCDescriptor{Method: "settings.commitWorkCalendar", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "workspace.calendar", Owner: GoSidecar, Effect: WriteEffect}) ||
		got[49] != (RPCDescriptor{Method: "settings.readWorkCalendar", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "workspace.calendar", Owner: GoSidecar, Effect: ReadEffect}) ||
		got[50] != (RPCDescriptor{Method: "table.applyPaste", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "data.paste", Owner: GoSidecar, Effect: WriteEffect}) ||
		got[51] != (RPCDescriptor{Method: "table.previewPaste", Scope: WorkspaceScope, Audience: RendererPublic, CapabilityID: "data.paste", Owner: GoSidecar, Effect: ReadEffect}) {
		t.Fatalf("goSidecar descriptors = %#v", got)
	}
	hostMethods := []string{"command.list", "command.run", "data.importHistory", "file.applyHostChange", "file.saveHostFile", "gridState.get", "gridState.save", "path.registerExportTarget", "path.registerImportSource", "path.requestExportTarget", "path.requestImportSource", "path.resolveGrant", "path.revokeExportTarget", "plugin.cancelInstall", "settings.readDevice", "settings.saveDevice", "shortcut.delete", "shortcut.launch", "shortcut.list", "shortcut.save", "task.cancel", "task.create", "task.status"}
	hostDescriptors := CurrentOwnerRPCDescriptors(WpfHost)
	if len(hostDescriptors) != len(hostMethods) {
		t.Fatalf("wpfHost count = %d", len(hostDescriptors))
	}
	for index, method := range hostMethods {
		if hostDescriptors[index].Method != method {
			t.Fatalf("wpfHost descriptor = %#v, want %s", hostDescriptors[index], method)
		}
	}

	descriptors[0].Method = "mutated"
	if got := RPCDescriptors()[0].Method; got != "command.list" {
		t.Fatalf("RPCDescriptors leaked mutable storage: first method = %q", got)
	}
}
