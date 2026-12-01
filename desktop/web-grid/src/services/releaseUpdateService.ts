import { defineStore } from "pinia";
import { ref } from "vue";
import type { ReleaseDownloadProgress, ReleaseUpdateCheckResult } from "@/contracts/releaseUpdateContracts";
import { t } from "@/i18n";
import { useHostBridge } from "./bridgeContext";

export const useReleaseUpdateService = defineStore("releaseUpdate", () => {
  const bridge = useHostBridge();
  const releaseUpdate = ref<ReleaseUpdateCheckResult | null>(null);
  const releaseUpdatePhase = ref<"idle" | "savingProxy" | "checking" | "installing" | "restarting">("idle");
  const releaseUpdateError = ref<string | null>(null);
  const downloadProgress = ref<ReleaseDownloadProgress | null>(null);

  async function check(): Promise<void> {
    if (releaseUpdatePhase.value !== "idle") return;
    releaseUpdatePhase.value = "checking";
    releaseUpdateError.value = null;
    try {
      releaseUpdate.value = await bridge.request("update.check", {});
    } catch (error) {
      releaseUpdateError.value = error instanceof Error ? error.message : t("settings.update.checkFailed");
    } finally {
      releaseUpdatePhase.value = "idle";
    }
  }

  async function install(): Promise<void> {
    if (releaseUpdatePhase.value !== "idle") return;
    releaseUpdatePhase.value = "installing";
    releaseUpdateError.value = null;
    downloadProgress.value = null;
    let unsubscribe: (() => void) | undefined;
    try {
      const handle = bridge.requestWithHandle("update.install", {});
      unsubscribe = bridge.on("update.downloadProgress", (progress) => {
        if (progress?.requestId === handle.requestId) downloadProgress.value = progress;
      });
      await handle.promise;
      releaseUpdatePhase.value = "restarting";
    } catch (error) {
      releaseUpdateError.value = error instanceof Error ? error.message : t("settings.update.installFailed");
      releaseUpdatePhase.value = "idle";
    } finally {
      unsubscribe?.();
    }
  }

  return { releaseUpdate, releaseUpdatePhase, releaseUpdateError, downloadProgress, check, install };
});
