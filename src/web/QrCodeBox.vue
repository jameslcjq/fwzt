<script setup lang="ts">
import { ref, watch } from 'vue'
import { ElButton } from 'element-plus'
import QRCode from 'qrcode'

const props = withDefaults(defineProps<{
  url: string
  caption?: string
  downloadName?: string
  size?: number
}>(), {
  caption: '微信或手机扫码直接打开',
  downloadName: '二维码',
  size: 200,
})

const dataUrl = ref('')
const renderError = ref('')

let seq = 0
watch(
  () => props.url,
  async (val) => {
    const id = ++seq
    renderError.value = ''
    if (!val) {
      dataUrl.value = ''
      return
    }
    try {
      const png = await QRCode.toDataURL(val, {
        width: 400,
        margin: 2,
        errorCorrectionLevel: 'M',
      })
      if (id === seq) dataUrl.value = png
    } catch (err) {
      if (id === seq) {
        dataUrl.value = ''
        renderError.value = err instanceof Error ? err.message : '二维码生成失败'
      }
    }
  },
  { immediate: true },
)

function downloadPng() {
  if (!dataUrl.value) return
  const a = document.createElement('a')
  a.href = dataUrl.value
  const safeName = props.downloadName.replace(/[\\/:*?"<>|]/g, '_').trim() || '二维码'
  a.download = `${safeName}.png`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
}
</script>

<template>
  <div v-if="url" class="qr-box">
    <div v-if="dataUrl" class="qr-frame">
      <img :src="dataUrl" :alt="caption" :width="size" :height="size" class="qr-img">
    </div>
    <p v-else-if="renderError" class="ui-error" role="alert">{{ renderError }}</p>
    <p v-if="caption" class="qr-caption">{{ caption }}</p>
    <ElButton v-if="dataUrl" size="small" @click="downloadPng">下载二维码（PNG）</ElButton>
  </div>
</template>

<style scoped>
.qr-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.5rem;
  padding: 0.9rem;
  border: 1px solid var(--border, #e5e7eb);
  border-radius: 8px;
  background: #fff;
}
.qr-frame {
  padding: 0.35rem;
  background: #fff;
  border: 1px solid #f1f5f9;
  border-radius: 6px;
  line-height: 0;
}
.qr-img {
  display: block;
  max-width: 100%;
  height: auto;
}
.qr-caption {
  margin: 0;
  font-size: 0.85rem;
  color: var(--ink-muted, #64748b);
  text-align: center;
}
</style>
