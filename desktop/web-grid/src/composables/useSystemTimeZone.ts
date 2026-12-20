import { computed, onBeforeUnmount, onMounted, readonly, ref } from "vue";
import { currentLocale } from "@/i18n";

function resolveSystemTimeZone(): string | undefined {
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone });
    return timeZone;
  } catch {
    return undefined;
  }
}

export function useSystemTimeZone() {
  const timeZone = ref(resolveSystemTimeZone());

  function refresh(): void {
    const next = resolveSystemTimeZone();
    if (next !== timeZone.value) timeZone.value = next;
  }

  function refreshWhenVisible(): void {
    if (document.visibilityState === "visible") refresh();
  }

  onMounted(() => {
    window.addEventListener("timezonechange", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    refresh();
  });

  onBeforeUnmount(() => {
    window.removeEventListener("timezonechange", refresh);
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refreshWhenVisible);
  });

  return readonly(timeZone);
}

/** Both search forms explicitly label their datetime-local inputs as UTC. */
export function utcFilterInstant(value: string): string | null {
  if (!value) return null;
  const instant = Date.parse(`${value}Z`);
  return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
}

export function useRevisionTimeFormat() {
  const timeZone = useSystemTimeZone();
  return computed(() => new Intl.DateTimeFormat(currentLocale.value, {
    dateStyle: "medium", timeStyle: "short", timeZone: timeZone.value,
  }));
}
