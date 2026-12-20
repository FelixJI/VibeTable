import { defineStore } from "pinia";
import { computed, ref, shallowRef, watch } from "vue";
import type {
  SearchFilter,
  SearchHit,
  SearchRequest,
  SearchResolveResult,
  SearchSort,
  SearchStatus,
} from "@/contracts/generated/workbench";
import { requestWorkspaceV2UiAction } from "@/services/workspaceV2UiPort";
import { WorkspaceV2RequestError } from "@/services/workspaceV2HostAdapter";
import {
  observeWorkspaceSearchTerminal,
  WORKSPACE_SEARCH_CANCEL_TERMINAL_BUDGET_MS,
  WORKSPACE_SEARCH_REBUILD_TERMINAL_BUDGET_MS,
} from "./workspaceSearchTerminalObserver";

const EMPTY_STATUS: SearchStatus = {
  state: "idle",
  generation: 0,
  checkpoint: null,
  processed: 0,
  total: null,
  errorCode: null,
};

const DEFAULT_SORT = [{ field: "score", direction: "desc" }] as const;

// Only the combinations exposed by the search form can reach the wire.
type FilterEdit =
  | ["kind", "eq", SearchHit["kind"] | null]
  | ["tableId" | "fieldId" | "mimeType", "contains", string | null]
  | ["extension" | "status", "eq", string | null]
  | ["sizeBytes", "gte" | "lte", number | null]
  | ["revisionTime", "before" | "after", string | null];

function requestErrorCode(error: unknown): string {
  if (error instanceof WorkspaceV2RequestError) return error.code;
  return error instanceof Error ? error.message : String(error);
}

function appendHits(previous: readonly SearchHit[], page: readonly SearchHit[]): SearchHit[] {
  // Only the new page needs an index. Refresh overlapping hits in their original position.
  const incoming = new Map(page.map((hit) => [hit.hitId, hit]));
  const result = previous.map((hit) => {
    const updated = incoming.get(hit.hitId);
    if (!updated) return hit;
    incoming.delete(hit.hitId);
    return updated;
  });
  return result.concat([...incoming.values()]);
}

export const useWorkspaceSearchStore = defineStore("workspace-search", () => {
  const query = ref("");
  const logic = ref<SearchRequest["logic"]>("and");
  const scope = ref<SearchRequest["scope"]>("current");
  const filters = shallowRef<readonly SearchFilter[]>([]);
  const sorts = shallowRef<readonly SearchSort[]>(DEFAULT_SORT);
  const hits = shallowRef<readonly SearchHit[]>([]);
  const nextCursor = ref<string | null>(null);
  const pageExpired = ref(false);
  const generation = ref(0);
  const status = ref<SearchStatus>({ ...EMPTY_STATUS });
  const searching = ref(false);
  const completed = ref(false);
  const rebuilding = ref(false);
  const cancelling = ref(false);
  const resolvingHitId = ref<string | null>(null);
  const requestFailure = ref<string | null>(null);
  const errorCode = computed(() => requestFailure.value ?? status.value.errorCode);
  let requestEpoch = 0;
  let resolveEpoch = 0;
  let lifecycleEpoch = 0;

  const term = computed(() => query.value.trim());
  const invalidRange = computed(() => {
    if (logic.value === "or") return null;
    const minimum = filterValue("sizeBytes", "gte");
    const maximum = filterValue("sizeBytes", "lte");
    if (typeof minimum === "number" && typeof maximum === "number" && minimum > maximum) {
      return "size";
    }
    const after = filterValue("revisionTime", "after");
    const before = filterValue("revisionTime", "before");
    if (typeof after === "string" && typeof before === "string" && after >= before) {
      return "date";
    }
    return null;
  });
  const canSearch = computed(() => !!term.value && !searching.value && !invalidRange.value);

  function filterValue(
    field: SearchFilter["field"],
    operator: SearchFilter["operator"],
  ): SearchFilter["value"] {
    return filters.value.find((item) => item.field === field && item.operator === operator)?.value
      ?? null;
  }

  function setFilter(...[field, operator, input]: FilterEdit): void {
    const value = typeof input === "string" ? input.trim() || null : input;
    if (filterValue(field, operator) === value) return;
    const retained = filters.value.filter(
      (item) => item.field !== field || item.operator !== operator,
    );
    filters.value = value === null ? retained : [...retained, { field, operator, value }];
  }

  function clearFilters(): void {
    filters.value = [];
    logic.value = "and";
  }

  function retireResolution(): void {
    resolveEpoch += 1;
    resolvingHitId.value = null;
  }

  function retirePage(): void {
    requestEpoch += 1;
    searching.value = false;
    nextCursor.value = null;
  }

  function expirePage(): void {
    if (nextCursor.value !== null) pageExpired.value = true;
    retirePage();
  }

  function invalidateResults(): void {
    retirePage();
    pageExpired.value = false;
    retireResolution();
    completed.value = false;
    requestFailure.value = null;
    if (hits.value.length) hits.value = [];
    generation.value = 0;
  }

  // Invalidate before another submit, cursor click or authority callback in the same tick.
  watch([term, logic, scope, filters, sorts], invalidateResults, { flush: "sync" });

  async function search(options: { append?: boolean } = {}): Promise<void> {
    const append = options.append === true;
    if (!canSearch.value || (append && nextCursor.value === null)) return;
    if (!append) invalidateResults();
    const epoch = ++requestEpoch;
    searching.value = true;
    requestFailure.value = null;
    try {
      const result = await requestWorkspaceV2UiAction({
        method: "workspaceSearch.query",
        params: {
          contractVersion: "1.0",
          query: term.value,
          logic: logic.value,
          filters: filters.value,
          sorts: sorts.value,
          scope: scope.value,
          cursor: append ? nextCursor.value : null,
          limit: 50,
        },
      });
      if (epoch !== requestEpoch) return;
      if (append && result.generation !== generation.value) {
        requestFailure.value = "workspace_search.cursor_stale";
        expirePage();
        return;
      }
      hits.value = append ? appendHits(hits.value, result.hits) : result.hits;
      nextCursor.value = result.nextCursor;
      generation.value = result.generation;
      completed.value = true;
    } catch (error) {
      if (epoch !== requestEpoch) return;
      requestFailure.value = requestErrorCode(error);
      if (requestFailure.value === "workspace_search.cursor_stale") expirePage();
    } finally {
      if (epoch === requestEpoch) searching.value = false;
    }
  }

  async function readStatus(): Promise<SearchStatus> {
    try {
      return await requestWorkspaceV2UiAction({ method: "workspaceSearch.status", params: {} });
    } catch (error) {
      return { ...status.value, state: "degraded", errorCode: requestErrorCode(error) };
    }
  }

  async function followIndex(
    initial: SearchStatus,
    epoch: number,
    cancel: boolean,
  ): Promise<SearchStatus | null> {
    if (initial.state !== "building") {
      status.value = initial;
      return initial;
    }
    return observeWorkspaceSearchTerminal({
      acceptedGeneration: initial.generation,
      initial,
      budgetMs: cancel ? WORKSPACE_SEARCH_CANCEL_TERMINAL_BUDGET_MS
        : WORKSPACE_SEARCH_REBUILD_TERMINAL_BUDGET_MS,
      timeoutCode: cancel ? "workspace_search.cancel_terminal_timeout"
        : "workspace_search.rebuild_terminal_timeout",
      ownsLifecycle: () => epoch === lifecycleEpoch,
      readStatus,
      publishObservation: (observed) => {
        status.value = observed;
      },
    });
  }

  async function updateIndex(action: "rebuild" | "cancel" | "refresh"): Promise<void> {
    const cancel = action === "cancel";
    if (cancelling.value || (cancel
      ? !rebuilding.value && status.value.state !== "building"
      : rebuilding.value)) return;
    const epoch = ++lifecycleEpoch;
    const startedAt = requestEpoch;
    const refresh = action === "refresh";
    if (cancel) {
      cancelling.value = true;
    } else if (!refresh) {
      rebuilding.value = true;
      status.value = { ...status.value, state: "building", processed: 0, total: null, errorCode: null };
    }
    if (!refresh) requestFailure.value = null;
    try {
      const initial = refresh ? await readStatus() : await requestWorkspaceV2UiAction({
        method: cancel ? "workspaceSearch.cancel" : "workspaceSearch.rebuild",
        params: {},
      });
      if (epoch !== lifecycleEpoch) return;
      const terminal = await followIndex(initial, epoch, cancel);
      if (epoch !== lifecycleEpoch || terminal?.state !== "ready") return;
      // Re-run an active query after promotion, never submit a newly typed draft.
      const promoted = initial.state === "building" && terminal.generation !== generation.value;
      if (!cancel && ((promoted && (completed.value || searching.value))
          || (!refresh && requestEpoch === startedAt))) {
        if (searching.value) retirePage();
        await search();
      }
    } catch (error) {
      if (epoch !== lifecycleEpoch) return;
      status.value = { ...status.value, state: "failed", errorCode: requestErrorCode(error) };
    } finally {
      if (epoch === lifecycleEpoch) {
        rebuilding.value = false;
        cancelling.value = false;
      }
    }
  }

  async function resolveHit(hit: SearchHit): Promise<SearchResolveResult | null> {
    const epoch = ++resolveEpoch;
    resolvingHitId.value = hit.hitId;
    requestFailure.value = null;
    try {
      const result = await requestWorkspaceV2UiAction({
        method: "workspaceSearch.resolveHit",
        params: { contractVersion: "1.0", scope: scope.value, hit },
      });
      if (epoch !== resolveEpoch) return null;
      if (result.hit.kind !== hit.kind || result.hit.canonicalId !== hit.canonicalId
        || result.hit.openTarget.documentId !== hit.openTarget.documentId) {
        requestFailure.value = "workspace_search.target_mismatch";
        return null;
      }
      if (result.status === "stale") {
        hits.value = hits.value.map((candidate) => (
          candidate.hitId === hit.hitId ? result.hit : candidate
        ));
        expirePage();
      }
      return result;
    } catch (error) {
      if (epoch !== resolveEpoch) return null;
      const code = requestErrorCode(error);
      requestFailure.value = code;
      if (code === "workspace_search.hit_missing") {
        hits.value = hits.value.filter((candidate) => candidate.hitId !== hit.hitId);
        expirePage();
      }
      return null;
    } finally {
      if (epoch === resolveEpoch) resolvingHitId.value = null;
    }
  }

  function reset(): void {
    lifecycleEpoch += 1;
    invalidateResults();
    query.value = "";
    scope.value = "current";
    clearFilters();
    sorts.value = DEFAULT_SORT;
    status.value = { ...EMPTY_STATUS };
    rebuilding.value = false;
    cancelling.value = false;
  }

  return {
    query,
    logic,
    scope,
    filters,
    sorts,
    hits,
    nextCursor,
    pageExpired,
    generation,
    status,
    searching,
    completed,
    rebuilding,
    cancelling,
    resolvingHitId,
    requestFailure,
    errorCode,
    canSearch,
    invalidRange,
    filterValue,
    setFilter,
    clearFilters,
    search,
    refreshStatus: () => updateIndex("refresh"),
    rebuild: () => updateIndex("rebuild"),
    cancelRebuild: () => updateIndex("cancel"),
    resolveHit,
    retireResolution,
    reset,
  };
});
