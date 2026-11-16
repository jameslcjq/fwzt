<script setup lang="ts">
import { ElInput } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import GenericTable, { type Column } from './GenericTable.vue'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string }>()
const emit = defineEmits<{ expired: [] }>()

const columns: Column[] = [
  { key: 'name', label: '姓名' },
  { key: 'identity', label: '证件号' },
]
const rows = ref<Record<string, unknown>[]>([])
const keyword = ref('')
const busy = ref(false)
const error = ref('')

const shown = computed(() => {
  const text = keyword.value.trim()
  return text ? rows.value.filter(row => String(row.name ?? '').includes(text)) : rows.value
})

async function load() {
  busy.value = true
  error.value = ''
  try {
    const data = await schoolRequest(props.schoolUid, 'people')
    if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected people response')
    rows.value = data
  } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally {
    busy.value = false
  }
}

onMounted(() => { void load() })
</script>

<template>
  <section aria-labelledby="people-title">
    <h2 id="people-title" class="page-subtitle">人员列表（{{ shown.length }} 人）</h2>
    <div class="ui-field people-search">
      <label for="people-keyword">按姓名查找</label>
      <ElInput id="people-keyword" v-model="keyword" clearable :disabled="busy" />
    </div>
    <p v-if="busy" role="status">正在加载…</p>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <GenericTable :columns="columns" :rows="shown" empty="没有找到人员。" />
  </section>
</template>

<style scoped>
.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; }
.people-search { max-width: 20rem; margin-bottom: 0.75rem; }
</style>
