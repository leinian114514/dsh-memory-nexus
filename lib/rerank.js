/**
 * 本地 reranker（cross-encoder 重排，2026-12-19 / opt6）
 *
 * 为什么加：2026-12-18 调研里两处都点到 —— cross-encoder 把 (query, 候选) 成对读一遍再打分，
 * 比 BM25 / 双塔向量（各自独立编码）准。我们的混合检索只用 RRF 看排名，没有「逐条仔细读」这一步。
 *
 * 模型：Xenova/bge-reranker-base（transformers.js 转换版，q8 量化 ONNX 279MB）。
 * 默认放 <插件>/models/bge-reranker-base/（与向量模型同处）；可用 config.rerankerModelDir
 * 或环境变量 DSH_RERANKER_DIR 指到别处。
 * 依赖可选：模型不在 / 加载失败 → getReranker() 返回 null，memory_search 原样退回原排序
 *（跟 vector.js 的优雅降级一个路子）。
 * 线程数照 vector.js 的教训限死（别把核吃满、别卡鼠标）。
 *
 * ⚠️ 为什么不用 pipeline('text-classification')：该模型 config 里 id2label 只有 1 个类别
 *（num_labels=1，输出是单个相关度 logit），pipeline 会对这一个 logit 做 softmax →
 * 分数恒等于 1.000（实测踩过）。所以手动 AutoTokenizer + AutoModelForSequenceClassification
 * 取原始 logit，再 sigmoid 成 0~1。
 * 实测（q8，4 线程）：加载约 0.6~0.7s；批量 3 对 ~32ms；相关 logit 2.92 vs 不相关 −10.18 / −5.06。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_MODEL_DIR = path.join(__dirname, '..', 'models', 'bge-reranker-base')
const RERANK_THREADS = Math.max(2, Math.min(4, os.cpus().length - 4))
/** 每条候选喂给 cross-encoder 的最大字符数（bge-reranker-base 上限 512 token，中文约 400 字出头） */
const MAX_DOC_CHARS = 480
/** sigmoid：logit → 0~1 的相关度分（只用于排序和展示，越大越相关） */
const sigmoid = (x) => 1 / (1 + Math.exp(-x))

let rankerPromise = null
let rankerDir = ''

export function setRerankerModelDir(dir) {
  rankerDir = String(dir || '')
  rankerPromise = null
}

/** 模型目录（config.rerankerModelDir > 环境变量 DSH_RERANKER_DIR > 默认 <插件>/models/bge-reranker-base） */
export function rerankerModelDir() {
  return rankerDir || process.env.DSH_RERANKER_DIR || DEFAULT_MODEL_DIR
}

/** 模型在不在（只看文件，不加载模型；文件太小 = 没下完，当没有） */
export function rerankerAvailable() {
  try {
    const f = path.join(rerankerModelDir(), 'onnx', 'model_quantized.onnx')
    return fs.existsSync(f) && fs.statSync(f).size > 1024 * 1024
  } catch {
    return false
  }
}

/**
 * 拿一个 rerank 函数：async (query, docs: string[]) => number[]（sigmoid(logit) ∈ 0~1，越大越相关）。
 * 模型不在/加载失败 → null（调用方原样退回）。
 */
export function getReranker() {
  if (rankerPromise) return rankerPromise
  rankerPromise = (async () => {
    try {
      if (!rerankerAvailable()) return null
      const dir = path.resolve(rerankerModelDir())
      const { env, AutoTokenizer, AutoModelForSequenceClassification } = await import('@huggingface/transformers')
      env.allowRemoteModels = false
      env.localModelPath = path.dirname(dir)
      const name = path.basename(dir)
      const tokenizer = await AutoTokenizer.from_pretrained(name, { local_files_only: true })
      const model = await AutoModelForSequenceClassification.from_pretrained(name, {
        dtype: 'q8',
        local_files_only: true,
        session_options: { intraOpNumThreads: RERANK_THREADS, interOpNumThreads: 1 },
      })
      return async (query, docs) => {
        const q = String(query ?? '')
        const list = (docs || []).map((d) => String(d ?? '').trim().slice(0, MAX_DOC_CHARS))
        if (!list.length) return []
        // 批量：同一 query × 多条候选一次前向（实测 3 对 ~32ms）
        try {
          const inputs = await tokenizer(list.map(() => q), {
            text_pair: list,
            padding: true,
            truncation: true,
            max_length: 512,
          })
          const out = await model(inputs)
          const data = out?.logits?.data
          if (data && data.length === list.length) {
            // 2026-12-23（发布前审计 P1）：NaN/Infinity 不是 0.5 分——整批按失败处理（退回逐对路径）
            const arr = Array.from(data, (x) => Number(x))
            if (arr.every((x) => Number.isFinite(x))) return arr.map(sigmoid)
          }
        } catch {
          /* 批量失败 → 逐对退 */
        }
        const scores = []
        for (const d of list) {
          try {
            const inputs = await tokenizer(q, { text_pair: d, padding: true, truncation: true, max_length: 512 })
            const out = await model(inputs)
            const v = Number(out?.logits?.data?.[0])
            scores.push(Number.isFinite(v) ? sigmoid(v) : 0)
          } catch {
            scores.push(0)
          }
        }
        return scores
      }
    } catch (e) {
      try {
        console.warn('[dsh-memory] reranker 不可用：' + (e && e.message))
      } catch {}
      return null
    }
  })().then((fn) => {
    // 2026-12-23（发布前审计 P1）：加载失败（null）**不缓存** —— 下次调用还会重试，
    // 模型补齐 / 依赖装好后能自己恢复（原来把 resolved(null) 永久缓存，开关开了也永远不生效）。
    if (!fn) rankerPromise = null
    return fn
  })
  return rankerPromise
}
