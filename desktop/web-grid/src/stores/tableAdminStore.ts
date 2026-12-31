import { computed, reactive, ref, watch } from "vue";
import { defineStore } from "pinia";
import { useWorkspaceSessionStore } from "./workspaceSessionStore";
import { validateTableName } from "@/services/tableAdminValidation";

export type TableAdminPhase =
  | "idle"
  | "creating"
  | "submitting"
  | "deleting"
  | "failed";

/**
 * Owns only the create/delete form and submission state. The collections
 * catalog itself lives in `workspaceStore` (#509): this store no longer keeps
 * a second, independently updated copy that can drift from the sidebar.
 */
export const useTableAdminStore = defineStore("tableAdmin", () => {
  const phase = ref<TableAdminPhase>("idle");
  const pendingDelete = ref<string | null>(null);
  const error = ref<string | null>(null);
  const form = reactive({ name: "" });

  // A document table can commit before the catalog reply reaches Files.
  // A switch may cancel the host lease even if the same session resumes.
  const session = useWorkspaceSessionStore();
  // Correlation survives dismissing the form. The ID snapshot is only a
  // freshness check, never a second source for the visible directory.
  const creation = ref<{
    kind: "create" | "duplicate";
    name: string;
    requestId: string;
    existingIds: ReadonlySet<string>;
    state: "pending" | "unknown" | "unavailable" | "unverified";
    checking: boolean;
  } | null>(null);
  const ledgerSubmission = ref<
    | { state: "pending" | "unknown"; name: string }
    | { state: "created"; name: string; tableId: string }
    | null
  >(null);
  watch([() => session.activeWorkspaceId, () => session.sessionEpoch], () => {
    creation.value = null;
    ledgerSubmission.value = null;
  }, { flush: "sync" });
  watch(() => session.isTransitioning, transitioning => {
    if (transitioning && creation.value) {
      // Even a cancelled switch retires the old host lease and continuations.
      creation.value = { ...creation.value, state: "unknown", checking: false };
    }
    const current = ledgerSubmission.value;
    // Keep the same submission so a correlated late reply can still settle it.
    if (transitioning && current?.state === "pending") current.state = "unknown";
  }, { flush: "sync" });

  const canSubmit = computed(() =>
    !creation.value && !session.isTransitioning &&
    (phase.value === "creating" || phase.value === "failed")
    && validateTableName(form.name) === null);

  function acknowledgeCreation(): void {
    if (creation.value?.state !== "unverified" || creation.value.checking) return;
    creation.value = null;
    close();
  }

  function openCreate(): void {
    phase.value = "creating";
    form.name = "";
    error.value = null;
  }

  function beginSubmit(): void {
    phase.value = "submitting";
    error.value = null;
  }

  function requestDelete(name: string): void {
    pendingDelete.value = name;
    phase.value = "deleting";
    error.value = null;
  }

  function succeed(): void {
    phase.value = "idle";
    form.name = "";
    pendingDelete.value = null;
    error.value = null;
  }

  function fail(message: string): void {
    phase.value = "failed";
    error.value = message;
  }

  function close(): void {
    phase.value = "idle";
    pendingDelete.value = null;
    error.value = null;
  }

  return {
    phase,
    pendingDelete,
    ledgerSubmission,
    creation,
    acknowledgeCreation,
    error,
    form,
    canSubmit,
    openCreate,
    beginSubmit,
    requestDelete,
    succeed,
    fail,
    close,
  };
});
