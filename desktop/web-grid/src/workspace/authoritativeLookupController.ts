import { onScopeDispose, watch } from "vue";

import type {
  ColumnSchema,
  LookupDefinition,
  LookupQueryResult,
  RelationLookupCapabilities,
  SchemaSnapshot,
  TablePage,
  TableQuery,
} from "@/contracts";
import {
  buildAuthoritativeLookupViewQuery,
  buildLookupProjectionFieldRefs,
} from "@/services/relationLookupQuery";
import type { useRelationLookupService } from "@/services/relationLookupService";
import {
  createNotificationDeduper,
  relationLookupErrorMessage,
  relationLookupNoticeKey,
} from "@/services/notificationPolicy";

type QueryLookups = ReturnType<typeof useRelationLookupService>["queryLookups"];

export interface AuthoritativeLookupController {
  recordQuery(query: TableQuery): void;
  /** null suspends projections during a page transition; undefined resumes the normal view. */
  setQueryOverride(query: TableQuery | null | undefined): void;
  /** True only after all required projections apply, or a ready context needs no query. */
  refresh(): Promise<boolean>;
  refreshLabels(): Promise<boolean>;
}

export interface AuthoritativeLookupDependencies {
  readonly currentTable: () => string | null;
  readonly tablePage: () => TablePage | null;
  readonly loadedRows: () => readonly Record<string, unknown>[];
  readonly columns: () => readonly ColumnSchema[] | null;
  readonly datasetReady: () => boolean;
  readonly pageGeneration: () => number;
  readonly schemaRevision: () => string | null;
  readonly dataRevision: () => number | null;
  readonly contextGeneration: () => number;
  readonly relationSchema: () => SchemaSnapshot | null;
  readonly capabilities: () => RelationLookupCapabilities | null;
  readonly lookups: () => readonly LookupDefinition[];
  readonly resetContext: () => void;
  readonly loadContext: (collection: string) => Promise<unknown>;
  readonly queryLookups: QueryLookups;
  readonly acceptResult: (result: LookupQueryResult, currentDataRevision: number, labelsOnly?: boolean) => boolean;
  readonly clearEditRejection: () => void;
  readonly reportError: (content: string) => void;
}

export function createAuthoritativeLookupController(
  dependencies: AuthoritativeLookupDependencies,
): AuthoritativeLookupController {
  const shouldShowNotification = createNotificationDeduper();
  let requestGeneration = 0;
  let labelGeneration = 0;
  let interactiveQuery: TableQuery | null = null;
  let queryOverride: TableQuery | null | undefined;
  let disposed = false;
  onScopeDispose(() => {
    disposed = true;
    requestGeneration += 1;
    labelGeneration += 1;
  });

  watch(
    dependencies.currentTable,
    (collection) => {
      dependencies.clearEditRejection();
      interactiveQuery = null;
      queryOverride = undefined;
      requestGeneration += 1;
      labelGeneration += 1;
      if (!collection) {
        dependencies.resetContext();
        return;
      }
      void dependencies.loadContext(collection);
    },
    { immediate: true, flush: "sync" },
  );

  watch(
    [dependencies.currentTable, dependencies.schemaRevision],
    ([collection, schemaRevision]) => {
      if (
        collection
        && schemaRevision
        && dependencies.relationSchema()?.schemaRevision !== schemaRevision
      ) void dependencies.loadContext(collection);
    },
  );

  watch(
    [
      () => dependencies.relationSchema()?.lookupRevision,
      () => dependencies.capabilities()?.lookupQueryV1,
      dependencies.datasetReady,
      dependencies.pageGeneration,
      dependencies.dataRevision,
    ],
    () => { void refresh(); },
  );

  async function refresh(labelsOnly = false): Promise<boolean> {
    if (disposed || queryOverride === null) return false;
    const generation = labelsOnly ? ++labelGeneration : ++requestGeneration;
    const contextGeneration = dependencies.contextGeneration();
    const collection = dependencies.currentTable();
    const page = dependencies.tablePage();
    const columns = dependencies.columns();
    const relationSchema = dependencies.relationSchema();
    const capabilities = dependencies.capabilities();
    const lookups = dependencies.lookups();
    const dataRevision = dependencies.dataRevision();
    if (
      !collection
      || !page
      || page.table !== collection
      || !columns
      || !dependencies.datasetReady()
      || !capabilities
      || !relationSchema
      || relationSchema.collection !== collection
      || relationSchema.schemaRevision !== dependencies.schemaRevision()
      || dataRevision === null
    ) return false;
    if (lookups.length === 0 && !columns.some(column => column.kind === "relation")) return true;
    if (!capabilities.lookupQueryV1) return false;
    const stillCurrent = (): boolean =>
      generation === (labelsOnly ? labelGeneration : requestGeneration)
      && contextGeneration === dependencies.contextGeneration()
      && collection === dependencies.currentTable();
    const projectLabelsOnly = labelsOnly || lookups.length === 0;
    const fieldRefs = projectLabelsOnly ? [] : buildLookupProjectionFieldRefs(lookups);
    // Query AST uses physical column names; stable IDs are schema identities,
    // not query fields. Lookup output projection fieldRefs stay separate.
    const fieldRefByName = new Map(columns.map(column => [
      column.fieldId ?? column.name,
      column.name,
    ]));
    const source = queryOverride ?? interactiveQuery ?? page.querySnapshot?.normalizedQuery ?? {};
    const offset = queryOverride?.offset ?? page.offset;
    const limit = queryOverride?.limit ?? page.limit;
    try {
      const queries: Array<Parameters<QueryLookups>[0]["query"]> = [];
      if (projectLabelsOnly) {
        // Labels decorate the rows already loaded across all cursor windows.
        // Reapplying the first page's filters/offset would miss later windows
        // or rows whose related display value just stopped matching a filter.
        const ids = [...new Set(dependencies.loadedRows().flatMap((row) => {
          const id = row.rowKey ?? row.id;
          return typeof id === "string" || typeof id === "number" ? [String(id)] : [];
        }))];
        for (let offset = 0; offset < ids.length; offset += 200) {
          const batch = ids.slice(offset, offset + 200);
          queries.push({
            filters: [{ field: relationSchema.primaryKey, operator: "in", value: batch }],
            sorts: [], groups: [], offset: 0, limit: batch.length,
          });
        }
      } else {
        const { filters, sorts, groups } = buildAuthoritativeLookupViewQuery(source, fieldRefByName);
        queries.push({ filters, sorts, groups, offset, limit: Math.min(limit, 500) });
      }
      for (const query of queries) {
        if (!stillCurrent() || dependencies.dataRevision() !== dataRevision) return false;
        const result = await dependencies.queryLookups({ collection, fieldRefs, query });
        if (
          !stillCurrent()
          || dependencies.dataRevision() !== dataRevision
          || result.snapshot.dataRevision !== dataRevision
        ) return false;
        if (!dependencies.acceptResult(result, dataRevision, projectLabelsOnly)) return false;
      }
      return true;
    } catch (error) {
      if (!stillCurrent()) return false;
      const content = relationLookupErrorMessage(error);
      if (content && shouldShowNotification(relationLookupNoticeKey(error))) {
        dependencies.reportError(content);
      }
      return false;
    }
  }

  function recordQuery(query: TableQuery): void {
    requestGeneration += 1;
    labelGeneration += 1;
    interactiveQuery = query;
  }

  function setQueryOverride(query: TableQuery | null | undefined): void {
    requestGeneration += 1;
    labelGeneration += 1;
    queryOverride = query;
  }

  return { recordQuery, setQueryOverride, refresh, refreshLabels: () => refresh(true) };
}
