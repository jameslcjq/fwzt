import { existsSync } from 'node:fs'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { solveTimetable } from './solver.js'
import type { SolveTimetableInput, SolveTimetableOutput } from './types.js'

if (!isMainThread && parentPort) {
  try {
    const result = solveTimetable(workerData as SolveTimetableInput)
    parentPort.postMessage({ ok: true, result })
  } catch (err) {
    parentPort.postMessage({ ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

const MAX_QUEUED_JOBS = 8
const MAX_TIME_LIMIT_MS = 15_000
let activeChain: Promise<unknown> = Promise.resolve()
let queuedCount = 0

export function runSolveTimetableInWorker(input: SolveTimetableInput): Promise<SolveTimetableOutput> {
  if (queuedCount >= MAX_QUEUED_JOBS) {
    return Promise.reject(new Error('当前自动排课排队任务较多，请稍后再试'))
  }
  const clampedInput: SolveTimetableInput = {
    ...input,
    timeLimitMs: Math.max(1000, Math.min(Number(input.timeLimitMs ?? 12_000) || 12_000, MAX_TIME_LIMIT_MS)),
  }
  queuedCount += 1
  const run = () => executeSingleWorker(clampedInput)
  const job = activeChain.then(run, run).finally(() => {
    queuedCount = Math.max(0, queuedCount - 1)
  })
  activeChain = job.then(
    () => undefined,
    () => undefined,
  )
  return job
}

function executeSingleWorker(input: SolveTimetableInput): Promise<SolveTimetableOutput> {
  const currentFile = __filename
  // If running compiled .js, launch a real worker_threads Worker to keep main event loop 100% responsive.
  if (currentFile.endsWith('.js') && existsSync(currentFile)) {
    return new Promise<SolveTimetableOutput>((resolve, reject) => {
      const worker = new Worker(currentFile, { workerData: input })
      const budgetMs = Math.max(1000, Math.min(Number(input.timeLimitMs ?? 12_000) || 12_000, MAX_TIME_LIMIT_MS))
      const timeoutMs = Math.max(5000, budgetMs + 5000)
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        void worker.terminate()
        reject(new Error('自动排课计算超时，请放宽排课规则或减少单次约束后重试'))
      }, timeoutMs)

      worker.once('message', (msg: { ok: boolean; result?: SolveTimetableOutput; error?: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void worker.terminate()
        if (msg.ok && msg.result) resolve(msg.result)
        else reject(new Error(msg.error || '排课计算异常'))
      })
      worker.once('error', err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void worker.terminate()
        reject(err)
      })
      worker.once('exit', code => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(new Error(code !== 0 ? `排课工作线程异常退出（code=${code}）` : '排课工作线程未返回结果即退出'))
      })
    })
  }

  // Fallback for direct TS execution
  return Promise.resolve(solveTimetable(input))
}
