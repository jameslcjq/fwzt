<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest, SchoolApiError } from './school-api'

// HR or the administrator ties each school account to the person it belongs to, so that person can read their own
// payroll under "我的工资". One person per account; every change is kept in a log the school cannot edit.
const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()
interface Binding { accountUid: string; loginName: string; displayName: string; personUid: string | null; personName: string | null }
interface Person { personUid: string; name: string }
const bindings = ref<Binding[]>([])
const people = ref<Person[]>([])
const choice = ref<Record<string, string>>({})
const busy = ref(false)
const error = ref('')
const notice = ref('')
const takenBy = computed(() => new Map(bindings.value.filter(row => row.personUid).map(row => [row.personUid as string, row.loginName])))

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (failure) {
    if (failure instanceof SchoolApiError && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally { busy.value = false }
}
function accept(value: unknown) {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error('Unexpected binding response')
  bindings.value = value as unknown as Binding[]
  choice.value = Object.fromEntries(bindings.value.map(row => [row.accountUid, row.personUid ?? '']))
}
const load = () => run(async () => {
  const [list, persons] = await Promise.all([schoolRequest(props.schoolUid, 'person-bindings'), schoolRequest(props.schoolUid, 'people')])
  accept(list)
  if (!Array.isArray(persons) || !persons.every(isRecord)) throw new Error('Unexpected people response')
  people.value = (persons as unknown as Person[]).map(({ personUid, name }) => ({ personUid, name }))
})
function save(row: Binding) {
  if (props.readOnly) return
  const personUid = choice.value[row.accountUid] || null
  void run(async () => {
    accept(await schoolRequest(props.schoolUid, 'person-bindings/' + encodeURIComponent(row.accountUid), { method: 'PUT', body: { personUid } }))
    notice.value = personUid ? row.loginName + ' 已对应到 ' + (people.value.find(person => person.personUid === personUid)?.name ?? '') + '。' : row.loginName + ' 已解除对应。'
  })
}
onMounted(load)
</script>

<template>
  <section class="bindings" aria-labelledby="bindings-title">
    <h2 id="bindings-title" class="page-subtitle">账号与人员</h2>
    <p class="hint">把本校的登录账号对应到人员后，这个人可以在“我的工资”里只查看自己的工资。对应和解除都会留下记录。</p>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />
    <div class="ui-table-wrap"><table>
      <thead><tr><th scope="col">登录名</th><th scope="col">姓名</th><th scope="col">对应人员</th><th scope="col">操作</th></tr></thead>
      <tbody>
        <tr v-for="row in bindings" :key="row.accountUid">
          <th scope="row">{{ row.loginName }}</th><td>{{ row.displayName }}</td>
          <td>
            <select v-model="choice[row.accountUid]" :aria-label="row.loginName + ' 对应的人员'" :disabled="busy || readOnly">
              <option value="">（不对应）</option>
              <option v-for="person in people" :key="person.personUid" :value="person.personUid"
                :disabled="takenBy.has(person.personUid) && takenBy.get(person.personUid) !== row.loginName">
                {{ person.name }}{{ takenBy.has(person.personUid) && takenBy.get(person.personUid) !== row.loginName ? '（已对应 ' + takenBy.get(person.personUid) + '）' : '' }}
              </option>
            </select>
          </td>
          <td><ElButton v-if="!readOnly" size="small" :disabled="busy || (choice[row.accountUid] || null) === row.personUid" @click="save(row)">保存</ElButton><span v-else class="hint">只读</span></td>
        </tr>
        <tr v-if="!bindings.length"><td colspan="4">本校还没有账号。</td></tr>
      </tbody>
    </table></div>
  </section>
</template>

<style scoped>
.bindings { display: grid; gap: 0.75rem; max-width: 56rem; }
.page-subtitle { margin: 0; font-size: 1rem; }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
</style>
