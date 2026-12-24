<script setup lang="ts">
/**
 * DocumentRenameDialog — 受控的文件改名对话框。父级按目标用 v-if 挂载，并
 * 负责定位标识、事务校验和宿主调用；这里只编辑名称主体并做本地校验，
 * emit("rename") 携带完整新文件名（保留原扩展名大小写，不含目录）。
 * 只把最后一个点且其前有字符的后缀当作扩展名；".env" 这类单点隐藏名按
 * 无扩展名处理，改成 ".local" 仍合法，而 "env.local" 算新增扩展名。
 */
import { computed, nextTick, ref, watch } from "vue";
import { NAlert, NButton, NInput, NModal, type InputInst } from "naive-ui";
import { t } from "@/i18n";

const props = defineProps<{ relativePath: string; busy: boolean; error: string }>();
const emit = defineEmits<{
  rename: [fullBasename: string];
  cancel: [];
}>();

// 与 sidecar 的 validWindowsPathComponent 对齐：控制字符、<>:"|?*、路径
// 分隔符，以及取首个点之前、去尾空格、不区分大小写后的保留设备名。
const INVALID_CHARACTERS = /[\u0000-\u001f<>:"|?*]|[/\\]/u;
const RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/u;

function suffixOf(name: string): string {
  // 只把最后一个点且其前有字符的后缀当作扩展名，所以 ".env" 没有扩展名。
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

function validWindowsName(name: string): boolean {
  if (!name || /[. ]$/.test(name) || INVALID_CHARACTERS.test(name)) return false;
  const separator = name.indexOf(".");
  const device = (separator < 0 ? name : name.slice(0, separator)).replace(/ +$/, "").toUpperCase();
  return !RESERVED_DEVICE.test(device);
}

function basenameOf(relativePath: string): string {
  return relativePath.slice(Math.max(relativePath.lastIndexOf("/"), relativePath.lastIndexOf("\\")) + 1);
}

const original = basenameOf(props.relativePath);
const extension = suffixOf(original);
const draft = ref(extension ? original.slice(0, original.length - extension.length) : original);
// 初始状态只禁用确认而不显示反馈；用户编辑后再说明阻止的原因。
const touched = ref(false);
const inputRef = ref<InputInst | null>(null);

// 不静默裁剪输入：原名可含前导空格，提交给父级的全名由输入原样拼出。
const fullBasename = computed(() => draft.value + extension);

/** 本地校验结果；null 表示可以提交。 */
const feedback = computed<string | null>(() => {
  const name = fullBasename.value;
  if (draft.value.trim() === "") return touched.value ? t("files.rename.empty") : null;
  if (!validWindowsName(name)) return t("files.rename.invalid");
  if (suffixOf(name) !== extension) return t("files.rename.noNewExtension");
  if (name === original) return touched.value ? t("files.rename.unchanged") : null;
  if (name.toLowerCase() === original.toLowerCase()) return t("files.rename.caseOnly");
  return null;
});
const canSubmit = computed(() => !props.busy && touched.value && feedback.value === null);

// 关闭 NModal 自带的初始聚焦（它会落到焦点哨兵），挂载后自己聚焦并只选中
// 名称主体；扩展名不可编辑，也不会被整体替换。
watch(inputRef, async (instance) => {
  if (!instance) return;
  await nextTick();
  instance.focus();
  instance.select();
}, { flush: "post" });

function onInput(value: string): void {
  draft.value = value;
  touched.value = true;
}

function confirm(): void {
  if (!canSubmit.value) return;
  emit("rename", fullBasename.value);
}

// 输入法合成中的 Enter 只是选字，不能提交。
function onEnter(event: KeyboardEvent): void {
  if (event.isComposing || event.keyCode === 229) return;
  confirm();
}

function requestClose(value: boolean): void {
  if (!value && !props.busy) emit("cancel");
}
</script>

<template>
  <NModal
    :show="true"
    preset="card"
    class="document-rename-dialog"
    :title="t('files.rename.title')"
    style="width: min(480px, calc(100vw - 32px))"
    :auto-focus="false"
    :closable="!props.busy"
    :mask-closable="!props.busy"
    :close-on-esc="!props.busy"
    @update:show="requestClose"
  >
    <div class="rename-body" data-testid="document-rename-dialog">
      <dl class="rename-meta">
        <dt>{{ t("files.rename.path") }}</dt>
        <dd data-testid="document-rename-path">{{ props.relativePath }}</dd>
      </dl>
      <div class="rename-field">
        <NInput
          ref="inputRef"
          :value="draft"
          :disabled="props.busy"
          :status="feedback ? 'error' : undefined"
          :placeholder="t('files.rename.name')"
          :input-props="{
            'aria-label': t('files.rename.name'),
            'aria-invalid': !!feedback,
            'aria-describedby': feedback ? 'document-rename-feedback' : undefined,
          }"
          data-testid="document-rename-input"
          @update:value="onInput"
          @keydown.enter="onEnter"
        />
        <span v-if="extension" class="rename-extension" data-testid="document-rename-extension">{{ extension }}</span>
      </div>
      <p v-if="extension" class="rename-hint">{{ t("files.rename.keepExtension", { extension }) }}</p>
      <p
        v-if="feedback"
        id="document-rename-feedback"
        class="rename-feedback"
        role="alert"
        data-testid="document-rename-feedback"
      >{{ feedback }}</p>
      <NAlert v-if="props.error" type="error" class="rename-error" data-testid="document-rename-error">
        {{ props.error }}
      </NAlert>
    </div>
    <template #footer>
      <div class="rename-actions">
        <NButton :disabled="props.busy" data-testid="document-rename-cancel" @click="emit('cancel')">
          {{ t("common.cancel") }}
        </NButton>
        <NButton
          type="primary"
          :disabled="!canSubmit"
          :loading="props.busy"
          data-testid="document-rename-confirm"
          @click="confirm"
        >
          {{ t("files.rename.action") }}
        </NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.rename-meta {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 0 var(--vt-space-3);
  margin: 0 0 var(--vt-space-3);
  font-size: var(--vt-font-caption);
}
.rename-meta dt { color: var(--vt-fg-muted); }
.rename-meta dd { margin: 0; color: var(--vt-fg-secondary); word-break: break-all; }
.rename-field { display: flex; align-items: stretch; }
.rename-field .n-input { flex: 1; min-width: 0; border-top-right-radius: 0; border-bottom-right-radius: 0; }
.rename-extension {
  display: inline-flex;
  align-items: center;
  padding: 0 12px;
  border: 1px solid var(--vt-border);
  border-left: 0;
  border-radius: 0 var(--vt-radius-md) var(--vt-radius-md) 0;
  color: var(--vt-fg-muted);
  background: var(--vt-bg-sunken);
  font-size: var(--vt-font-body);
  user-select: none;
}
.rename-hint {
  margin: var(--vt-space-2) 0 0;
  color: var(--vt-fg-muted);
  font-size: var(--vt-font-caption);
}
.rename-feedback {
  margin: var(--vt-space-2) 0 0;
  color: var(--vt-color-danger-600);
  font-size: var(--vt-font-caption);
}
.rename-error { margin-top: var(--vt-space-2); }
.rename-actions { display: flex; justify-content: flex-end; gap: 8px; }
</style>
