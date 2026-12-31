<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import { NAlert, NButton } from "naive-ui";
import type { ExportOutcome } from "@/composables/useFileTransfers";
import type { PinCopy } from "@/content/recordPinDelivery";
import { t } from "@/i18n";
import { revisionLabel } from "@/i18n/formatRevision";

const props = defineProps<{
  table: string;
  copies: readonly PinCopy[];
  links: number;
  busy: boolean;
  stale: boolean;
  outcome: ExportOutcome | null;
}>();
defineEmits<{ back: []; confirm: [] }>();

const heading = ref<HTMLElement | null>(null);
const result = ref<HTMLElement | null>(null);
onMounted(() => heading.value?.focus({ preventScroll: true }));
watch(() => props.outcome, () => result.value?.focus(), { flush: "post" });
</script>

<template>
  <section class="delivery" data-testid="record-pins-delivery">
    <div ref="heading" class="heading" tabindex="-1">
      <span>{{ table }}</span>
      <strong>{{ t("files.pinExport.review", { links, count: copies.length }) }}</strong>
    </div>
    <p v-if="!outcome && !busy">{{ t("files.pinExport.rule") }}</p>
    <div v-if="outcome" ref="result" role="status" tabindex="-1" data-testid="record-pins-outcome">
      <NAlert :type="outcome.type" :show-icon="false">{{ outcome.message }}</NAlert>
    </div>
    <p v-else-if="busy" role="status">{{ t("files.pinExport.pending") }}</p>
    <ol class="copies">
      <li v-for="({ pin, references }, index) in copies" :key="pin.linkId" data-testid="record-pin-copy">
        <div class="line">
          <small>{{ t("files.pinExport.copy", { index: index + 1 }) }}</small>
          <strong v-if="pin.versions.pinned">{{ t("files.results.pinLabel", {
            version: revisionLabel(pin.versions.pinned),
          }) }}</strong>
          <span v-if="references.length > 1">{{ t("files.pinExport.shared", { count: references.length }) }}</span>
        </div>
        <strong class="path">{{ pin.versions.relativePath }}</strong>
        <div v-for="link in references" :key="link.linkId" class="line reference">
          <span>{{ t(`recordLinks.role.${link.role}`) }}</span>
          <span>{{ link.title }}</span>
          <span v-if="link.summary">{{ link.summary }}</span>
          <small>{{ link.recordId }}</small>
        </div>
        <div v-if="outcome?.receipt || outcome?.needsCheck" class="line result">
          <strong>{{ t(`files.pinExport.${outcome.receipt?.items[index]?.status ?? "unknown"}`) }}</strong>
          <span class="path">{{ outcome.receipt?.items[index]?.fileName }}</span>
        </div>
      </li>
    </ol>
    <div v-if="!stale" class="buttons">
      <NButton :disabled="busy" size="small" data-testid="record-pins-back" @click="$emit('back')">
        {{ t("files.pinExport.back") }}
      </NButton>
      <NButton v-if="!outcome" size="small" type="primary" :loading="busy" :disabled="busy"
        data-testid="record-pins-confirm" @click="$emit('confirm')">
        {{ t("files.pinExport.confirm") }}
      </NButton>
    </div>
  </section>
</template>

<style scoped>
.delivery { width: 100%; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.heading, .line, .buttons { display: flex; align-items: baseline; gap: 4px 10px; flex-wrap: wrap; }
.heading { justify-content: space-between; }
p, ol { margin: 0; }
p, .reference, small { color: var(--vt-fg-muted); }
.copies { list-style: none; padding: 0; max-height: min(46vh, 410px); overflow: auto; }
li { display: grid; gap: 5px; padding: 12px 0; border-top: 1px solid var(--vt-border); }
.line:first-child strong { color: var(--vt-fg-accent); }
.path { white-space: pre-wrap; }
.result { padding-top: 4px; }
.buttons { justify-content: flex-end; }
</style>
