/**
 * 向量检索（v5，2026-11-20）
 *
 * 为什么加它：实测在真实库里，BM25 在"换说法"的查询上几乎全错 ——
 * 「压缩完还记得刚才说的话是怎么做的」按字面一个词都撞不上
 * 「压缩后补最近几轮原话」，于是返回一堆无关条目；向量比的是意思，能对上。
 * 20 个真实查询里向量赢 6、BM25 赢 1、平 3。
 *
 * 但**不替换 BM25**：字面对得上时 BM25 更稳（第 5 个查询就是它赢）。
 * 两路都跑，用 RRF 合并 —— 谁排前面由两边的排名共同决定，不用去比两种不可比的分数。
 *
 * 依赖是**可选的**：模型不在、@huggingface/transformers 没装，一律优雅降级回 BM25。
 * 插件主打的"零运行时依赖"不能被这个破坏，所以全部走动态 import + try。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MODEL_DIR = path.join(__dirname, '..', 'models', 'bge-small-zh-v1.5')
const CACHE_VERSION = 2 // v2: 每条带自己的指纹（updated_at）→ 可增量；v1 只有整体 sig

/**
 * 编码用的线程数。
 *
 * 🛑 2026-11-20 真机事故：第一次用默认线程数给全库上千条编码，
 *    onnxruntime 把**全部核心**吃满，**鼠标都动不了**，5 分钟没跑完。
 *    ⇒ 用「核数 − 4」：留 4 个给系统和语音输入之类的常驻任务。
 *      先前写成死 2 太保守，编码一次要跑好几分钟。
 */
// 2026-12-16：原来的「核数−4」在高核数机器上会开到 20 线程、把 CPU 拉满；降到最多 8 线程；
// 配合逐条增量后一次只编码少量条目，慢一点无妨。
const ENCODE_THREADS = Math.max(2, Math.min(8, os.cpus().length - 4))
/** 每编码多少条让出一次事件循环，别把界面拖死 */
const ENCODE_BATCH = 32

/** 编码器单例：第一次用才加载（约 240ms），之后复用 */
let encoderPromise = null

/**
 * 拿一个 encode 函数。拿不到就返回 null（调用方据此退回 BM25）。
 * @returns {Promise<null | ((texts: string[]) => Promise<Float32Array[]>)}
 */
export function getEncoder() {
  if (encoderPromise) return encoderPromise
  encoderPromise = (async () => {
    try {
      if (!fs.existsSync(path.join(MODEL_DIR, 'onnx', 'model.onnx'))) return null
      const { pipeline, env } = await import('@huggingface/transformers')
      // 只从本地目录找模型：Node 的 fetch 不走 HF_ENDPOINT，直连 huggingface.co 会超时
      env.allowRemoteModels = false
      env.localModelPath = path.join(__dirname, '..', 'models')
      const pipe = await pipeline('feature-extraction', 'bge-small-zh-v1.5', {
        dtype: 'fp32',
        local_files_only: true,
        // 🛑 线程数必须显式限死：默认会吃满所有核（真机实测把鼠标都卡住了）
        session_options: {
          intraOpNumThreads: ENCODE_THREADS,
          interOpNumThreads: 1,
        },
      })
      return async (texts) => {
        // 分批 + 每批之间让出事件循环：一次丢上千条进去会长时间占住主线程
        const all = []
        for (let i = 0; i < texts.length; i += ENCODE_BATCH) {
          const chunk = texts.slice(i, i + ENCODE_BATCH)
          const out = await pipe(chunk, { pooling: 'mean', normalize: true })
          const dim = out.dims[out.dims.length - 1]
          for (let k = 0; k < chunk.length; k++) {
            all.push(out.data.slice(k * dim, (k + 1) * dim))
          }
          if (i + ENCODE_BATCH < texts.length) {
            await new Promise((r) => setImmediate(r))
          }
        }
        return all
      }
    } catch {
      return null
    }
  })()
  return encoderPromise
}

/**
 * 数据目录覆盖（全局模式）。空 = 按工作区。
 * 与 db.js 的同名机制配套：索引/缓存必须跟着记忆库走，不能一个全局一个按工作区。
 */
let dataDirOverride = ''

/** 设置数据目录覆盖。传空/非字符串 = 恢复按工作区。 */
export function setDataDir(dir) {
  dataDirOverride = typeof dir === 'string' ? dir.trim() : ''
}

/** 向量缓存文件：跟着记忆库走，别放插件目录（默认每个工作区一份） */
const cachePathOf = (workspace) =>
  path.join(dataDirOverride || path.join(workspace, '.dsh-memory'), 'vec-cache.bin')

/**
 * 读缓存，或者给全库重新编码。
 *
 * 为什么缓存：上千条编码一次要几十秒，而条目没变就不该重算。
 * 用 `id + updated_at` 的指纹判断有没有变过 —— 任何一条改了或删了，整份重算
 * （条目数量级小，增量维护的复杂度不值得）。
 *
 * @returns {Promise<null | {ids: string[], vecs: Float32Array, dim: number}>}
 */
export async function loadDocVectors(workspace, docs, opts = {}) {
  const encode = await getEncoder()
  if (!encode) return null
  const cachePath = opts.cachePath || cachePathOf(workspace)
  if (docs.length === 0) return null

  const fpOf = (d) => String(d.updated_at || 0)

  // 缓存池：id -> { fp, vec }。v2 每条带自己的指纹（updated_at），可逐条增量复用。
  // 2026-12-16：旧版 v1 只有一个整体 sig —— 任何一条新增/改动都会让全库重编码
  //（本机 20 线程跑几十秒、CPU 拉满）。改成池后只编码新增/变更的条目。
  let dim = 0
  const have = new Map()
  let needWrite = false
  try {
    const raw = fs.readFileSync(cachePath)
    const nl = raw.indexOf(10)
    if (nl > 0) {
      const head = JSON.parse(raw.subarray(0, nl).toString('utf8'))
      const dataStart = nl + 1
      if (
        head.v === CACHE_VERSION &&
        head.dim > 0 &&
        Array.isArray(head.ids) &&
        Array.isArray(head.fps) &&
        head.ids.length === head.fps.length
      ) {
        const ab = raw.buffer.slice(raw.byteOffset + dataStart, raw.byteOffset + raw.byteLength)
        const data = new Float32Array(ab)
        if (data.length === head.ids.length * head.dim) {
          dim = head.dim
          for (let i = 0; i < head.ids.length; i += 1) {
            have.set(String(head.ids[i]), {
              fp: String(head.fps[i]),
              vec: data.subarray(i * dim, (i + 1) * dim),
            })
          }
        }
      } else if (
        head.v === 1 &&
        head.dim > 0 &&
        Array.isArray(head.ids) &&
        head.n === docs.length &&
        docs.length === head.ids.length
      ) {
        // v1 兼容（一次性迁移）：v1 只有整体 sig。sig 还对得上 = 这份向量就是当前这批 docs 的，
        // 直接把每条迁进池（fp 用当前 docs 的 updated_at）；对不上就按空池（重编码一次）。
        const sig = docs
          .map((d) => `${d.id}:${d.updated_at || 0}`)
          .sort()
          .join('|')
        if (head.sig === simpleHash(sig)) {
          const ab = raw.buffer.slice(raw.byteOffset + dataStart, raw.byteOffset + raw.byteLength)
          const data = new Float32Array(ab)
          if (data.length === head.ids.length * head.dim) {
            dim = head.dim
            const byId = new Map(docs.map((x) => [String(x.id), x]))
            for (let i = 0; i < head.ids.length; i += 1) {
              const id = String(head.ids[i])
              const d = byId.get(id)
              if (d) have.set(id, { fp: fpOf(d), vec: data.subarray(i * dim, (i + 1) * dim) })
            }
            needWrite = true
          }
        }
      }
    }
  } catch {
    /* 没缓存 / 坏了 → 空池重算 */
  }

  const todo = []
  for (let i = 0; i < docs.length; i += 1) {
    const e = have.get(String(docs[i].id))
    if (!e || e.fp !== fpOf(docs[i])) todo.push(i)
  }
  const vecTextOf = (d) =>
    `${d.title || ''}\n${String(d.content || '').slice(0, 2000)}`.trim()
  if (todo.length > 0) {
    // 不要截太短：实测截 512 字时向量质量明显下降（全文能排第 1，截断后排第 3）。
    const list = await encode(todo.map((i) => vecTextOf(docs[i])))
    const nd = list[0] ? list[0].length : 0
    if (!nd) return null
    if (dim && nd !== dim) {
      // 🛑 2026-12-23（发布前审计 P1）：维度变了（换模型/模型升级）→ 旧向量全部作废，
      //    必须把**全部** docs 重新编码。原来只 have.clear() 没重编其余条目，
      //    那些 docs 在下面构造 vecs 时变成全零向量（静默丢检索）。
      have.clear()
      dim = nd
      const all = await encode(docs.map(vecTextOf))
      if (!all.length || !all[0] || all[0].length !== dim) return null
      for (let i = 0; i < docs.length; i += 1) {
        have.set(String(docs[i].id), { fp: fpOf(docs[i]), vec: all[i] })
      }
      needWrite = true
    } else {
      if (!dim) dim = nd
      for (let k = 0; k < todo.length; k += 1) {
        const d = docs[todo[k]]
        have.set(String(d.id), { fp: fpOf(d), vec: list[k] })
      }
      needWrite = true
    }
  }

  if (needWrite) {
    try {
      const ids = [...have.keys()]
      const fps = []
      const buf = new Float32Array(ids.length * dim)
      for (let i = 0; i < ids.length; i += 1) {
        const e = have.get(ids[i])
        fps.push(e.fp)
        buf.set(e.vec, i * dim)
      }
      const head = Buffer.from(
        JSON.stringify({ v: CACHE_VERSION, dim, n: ids.length, ids, fps }) + '\n',
        'utf8',
      )
      fs.mkdirSync(path.dirname(cachePath), { recursive: true })
      fs.writeFileSync(
        cachePath,
        Buffer.concat([head, Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength)]),
      )
    } catch {
      /* 写不进缓存不算错，下次再算 */
    }
  }

  const ids = docs.map((d) => String(d.id))
  const vecs = new Float32Array(docs.length * dim)
  for (let i = 0; i < ids.length; i += 1) {
    const e = have.get(ids[i])
    if (e) vecs.set(e.vec, i * dim)
  }
  return { ids, vecs, dim }
}

/** 余弦 topK（向量已经归一化，点积就是余弦） */
export function vectorTopK(queryVec, store, k = 20) {
  const { ids, vecs, dim } = store
  // 2026-12-23：维度不匹配（模型换了但缓存没重建）时别越界/别拿垃圾分——返回空，调用方退回 BM25
  if (!queryVec || queryVec.length !== dim) return []
  const n = ids.length
  const scores = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    const base = i * dim
    for (let j = 0; j < dim; j++) s += vecs[base + j] * queryVec[j]
    scores[i] = s
  }
  const order = Array.from({ length: n }, (_, i) => i)
  order.sort((a, b) => scores[b] - scores[a])
  return order.slice(0, k).map((i) => ({ id: ids[i], score: scores[i] }))
}

/**
 * RRF 合并两路结果。
 *
 * 为什么不用"分数加权求和"：BM25 分和余弦相似度量纲完全不同
 * （实测 BM25 能到 75，余弦最大 1），归一化又会把两边的分布形状压平。
 * RRF 只看**排名**，天然免疫量纲问题，是混合检索的常规做法。
 */
export function rrfMerge(lists, opts = {}) {
  const k = opts.k || 60
  // 权重由调用方给。2026-12-16 曾用 [0.3, 1.0]（向量 1、BM25 0.3）；
  // 2026-12-17 在 40 条真实库评测集上重测后，index.js 的 memory_search 改为等权 [1.0, 1.0]
  //（hit@1 21→23 / hit@8 32→34 / MRR 0.614→0.673，纯语义 hit@8 不降）。
  const weights = Array.isArray(opts.weights) ? opts.weights : []
  const acc = new Map()
  lists.forEach((list, li) => {
    if (!Array.isArray(list)) return
    const w = Number.isFinite(weights[li]) ? weights[li] : 1
    list.forEach((hit, rank) => {
      const cur = acc.get(hit.id) || { id: hit.id, score: 0, hits: [] }
      cur.score += w / (k + rank + 1)
      cur.hits.push(hit)
      acc.set(hit.id, cur)
    })
  })
  return [...acc.values()].sort((a, b) => b.score - a.score)
}

function simpleHash(s) {
  let h = 5387
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36) + '-' + s.length
}

/**
 * 混合检索：BM25 的结果 + 向量结果，用 RRF 合并。
 *
 * 为什么要混合而不是直接换掉 BM25：实测 20 个真实查询里，
 * 向量在"换说法"时能救回 BM25 完全找不到的条目（赢 6 个），
 * 但字面对得上时 BM25 更稳（有 1 个查询是它赢）。两路都要。
 *
 * **任何一步失败都返回 null，调用方据此静默退回纯 BM25** ——
 * 搜索不能因为"向量没装好"而挂掉。
 *
 * @returns {Promise<null | string[]>} 合并后的 id 顺序（不含未命中的）
 */
export async function hybridRank(workspace, docs, query, bm25Hits, opts = {}) {
  try {
    const store = await loadDocVectors(workspace, docs, opts)
    if (!store) return null
    const encode = await getEncoder()
    if (!encode) return null
    const [qv] = await encode([String(query || '').slice(0, 512)])
    if (!qv) return null
    const vh = vectorTopK(qv, store, opts.vectorK || 30)
    const bm = (Array.isArray(bm25Hits) ? bm25Hits : []).map((h) => ({ id: h.id }))
    const merged = rrfMerge([bm, vh], { k: opts.rrfK || 60 })
    return merged.map((m) => m.id)
  } catch {
    return null
  }
}
