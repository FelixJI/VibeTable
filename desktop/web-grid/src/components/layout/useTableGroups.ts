import { computed, ref, watch } from "vue";
import { useWorkspaceSessionStore } from "@/stores/workspaceSessionStore";

interface TableGroup {
  name: string;
  collapsed: boolean;
  tables: string[];
}

function loadGroups(key: string): TableGroup[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(saved)) return [];
    const names = new Set<string>();
    const assigned = new Set<string>();
    const result: TableGroup[] = [];
    for (const item of saved) {
      if (!item || typeof item.name !== "string" || !item.name.trim()
        || names.has(item.name) || !Array.isArray(item.tables)) continue;
      names.add(item.name);
      const tables: string[] = [];
      for (const id of item.tables) {
        if (typeof id !== "string" || assigned.has(id)) continue;
        assigned.add(id);
        tables.push(id);
      }
      result.push({ name: item.name, collapsed: item.collapsed === true, tables });
    }
    return result;
  } catch {
    return [];
  }
}

// Sidebar preferences only. Always project onto the current catalog, including after restore.
export function useTableGroups() {
  const session = useWorkspaceSessionStore();
  const groups = ref<TableGroup[]>([]);
  const key = computed(() => session.activeWorkspaceId
    ? `vt:${session.activeWorkspaceId}:table-groups` : null);
  const editing = ref<string | null>(null);
  const draft = ref("");
  const conflict = computed(() => groups.value.some(group =>
    group.name === draft.value.trim() && group.name !== editing.value));

  watch(key, value => {
    groups.value = value ? loadGroups(value) : [];
    editing.value = null;
  }, { immediate: true, flush: "sync" });

  function persist() {
    if (!key.value) return;
    try {
      localStorage.setItem(key.value, JSON.stringify(groups.value));
    } catch {
      // Keep working in memory when local preferences are unavailable.
    }
  }

  function edit(name = "") {
    editing.value = name;
    draft.value = name;
  }

  function save() {
    const name = draft.value.trim();
    if (!name || conflict.value || editing.value === null) return;
    const group = groups.value.find(item => item.name === editing.value);
    if (group) group.name = name;
    else groups.value.push({ name, collapsed: false, tables: [] });
    editing.value = null;
    persist();
  }

  function dissolve() {
    groups.value = groups.value.filter(item => item.name !== editing.value);
    editing.value = null;
    persist();
  }

  function toggle(group: TableGroup) {
    group.collapsed = !group.collapsed;
    persist();
  }

  function move(table: string, name: string) {
    const target = groups.value.find(item => item.name === name);
    if (name && !target) return;
    for (const group of groups.value) {
      group.tables = group.tables.filter(id => id !== table);
    }
    if (target) {
      target.tables.push(table);
      target.collapsed = false;
    }
    persist();
  }

  return { groups, editing, draft, conflict, edit, save, dissolve, toggle, move };
}
