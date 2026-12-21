import { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"

// 存档固定在 OpenCode 配置目录下，避免软链安装时把会话数据写进插件仓库。
const configDirectory = process.env.XDG_CONFIG_HOME ? join(process.env.XDG_CONFIG_HOME, "opencode") : join(homedir(), ".config", "opencode")
const directory = pathToFileURL(join(configDirectory, "plugins", "keep-user-messages") + "/")
const run = promisify(execFile)
const heading = "## 原始用户消息"
const reminder = "注意：若本摘要与开头的原始用户消息冲突，以原始用户消息为准。"
// 保留全量用户消息注入，并说明 recent-context 中的用户条目与原始用户消息一致。
const summaryReminder = "注意：开头的原始用户消息是真实用户要求的权威版本；<recent-context> 是最近对话的逐字记录，其中 [User]: 条目与原始用户消息一致。若摘要与它们冲突，以原始用户消息为准；按时间顺序，靠后的用户要求覆盖先前冲突的要求。"

type Original = { id: string; text: string }
type Archive = {
  sessionID: string
  checkpointID: string | null
  frozenCount: number
  messages: Original[]
}
type CachedSnapshot = { key: string; checkpointID: string | null; nativeID?: string; prefix: string }

/**
 * 获取当前会话的原文文件地址。
 */
function archiveFile(sessionID: string) {
  if (!/^ses_[A-Za-z0-9_-]+$/.test(sessionID)) throw new Error("会话 ID 无效")
  return new URL(`${sessionID}.json`, directory)
}

/**
 * 只读取属于当前会话和压缩记录的冻结原文。
 */
async function readFrozen(sessionID: string, checkpointID: string): Promise<Original[] | undefined> {
  try {
    const archive: Archive = JSON.parse(await readFile(archiveFile(sessionID), "utf8"))
    if (archive.sessionID !== sessionID || archive.checkpointID !== checkpointID) return
    if (!Array.isArray(archive.messages) || !Number.isInteger(archive.frozenCount) || archive.frozenCount < 0 || archive.frozenCount > archive.messages.length) return
    const frozen = archive.messages.slice(0, archive.frozenCount)
    if (frozen.every(item => typeof item.id === "string" && typeof item.text === "string")) return frozen
  } catch {
    // 初次压缩、文件缺失或损坏时从会话历史恢复。
  }
}

/**
 * 原子保存原文，避免其他请求读到未写完的 JSON。
 */
async function save(archive: Archive) {
  const file = archiveFile(archive.sessionID)
  const temp = new URL(`${file.href}.${crypto.randomUUID()}.tmp`)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  try {
    await writeFile(temp, JSON.stringify(archive, null, 2) + "\n", { flag: "wx", mode: 0o600 })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

/**
 * 按存储顺序读取压缩前的用户原文，遇到第一条未压缩的用户消息即停止。
 */
async function recover(sessionID: string, firstActiveID?: string) {
  const originals: Original[] = []
  let cursor: string | undefined
  do {
    // V2 插件的 session.context 仅返回活动历史，完整消息分页接口由本机 CLI 访问。
    const query = cursor ? `cursor=${encodeURIComponent(cursor)}` : "order=asc"
    const path = `/api/session/${encodeURIComponent(sessionID)}/message?type=user&limit=100&${query}`
    const { stdout } = await run(process.execPath, ["api", "get", path], { timeout: 15_000, maxBuffer: 64 * 1024 * 1024 })
    const page = JSON.parse(stdout)
    if (!Array.isArray(page.data)) throw new Error("用户历史读取失败")
    for (const item of page.data) {
      if (item.type !== "user" || typeof item.id !== "string" || typeof item.text !== "string") throw new Error("用户消息格式无效")
      if (item.id === firstActiveID) return originals
      originals.push({ id: item.id, text: item.text })
    }
    if (!page.data.length || !page.cursor?.next) break
    if (page.cursor.next === cursor) throw new Error("用户消息分页未前进")
    cursor = page.cursor.next
  } while (cursor)
  if (firstActiveID) throw new Error("未找到活动消息边界")
  return originals
}

/**
 * 标识请求实际回放的原生压缩窗口，避免保留的用户 ID 相同时沿用旧快照。
 */
function nativeWindow(messages: unknown) {
  if (!Array.isArray(messages)) return
  for (let index = messages.length - 1; index >= 0; index--) {
    const content = messages[index]?.content
    if (!Array.isArray(content)) continue
    const part = content.find(item => item?.type === "compaction")
    if (!part) continue
    const hash = createHash("sha256").update(JSON.stringify([part.provider, part.id, part.encrypted, part.text])).digest("hex")
    return { index, id: `native:${hash}` }
  }
}

/**
 * 切换模型或凭证后，按实际回放的历史重新定位旧压缩边界。
 */
async function restoredWindow(event: SessionContext, native: ReturnType<typeof nativeWindow>): Promise<Archive> {
  const { sessionID } = event
  const messages = await recover(sessionID)
  const first = event.messages.find(message => message.role === "user")
  const part = first?.content[0]
  const isSummary = part?.type === "text" && part.text.startsWith("<conversation-checkpoint>") && !messages.some(item => item.id === first?.id)
  const summaryID = isSummary ? first?.id : null
  const checkpointID = native?.id ?? summaryID ?? null
  const visible = new Set(event.messages.slice(native ? native.index + 1 : 0).map(item => item.id))
  const start = messages.findIndex(item => visible.has(item.id))
  const frozenCount = checkpointID ? (start === -1 ? messages.length : start) : 0
  return { sessionID, checkpointID, frozenCount, messages }
}

/**
 * 以已完成的压缩记录划分冻结原文和当前轮次的消息。
 */
async function snapshot(ctx: Plugin.Context, event: SessionContext, native: ReturnType<typeof nativeWindow>): Promise<Archive> {
  const { sessionID } = event
  const history = await ctx.session.context({ sessionID })
  const checkpoint = history.find(message => message.type === "compaction" && message.status === "completed")
  if (checkpoint?.type === "compaction" && checkpoint.status === "completed" && checkpoint.native?.messages) {
    // context 返回最新压缩记录，模型可能只能回放更早的窗口。
    if (!native || nativeWindow(checkpoint.native.messages)?.id !== native.id) return restoredWindow(event, native)
  }
  const active = history.flatMap(message => message.type === "user" ? [{ id: message.id, text: message.text }] : [])
  const frozen = checkpoint ? await readFrozen(sessionID, checkpoint.id) ?? await recover(sessionID, active[0]?.id) : []
  return { sessionID, checkpointID: checkpoint?.id ?? null, frozenCount: frozen.length, messages: [...frozen, ...active] }
}

/**
 * 按消息边界保留原文和空白，并说明历史要求的优先顺序。
 */
function format(originals: Original[]) {
  if (!originals.length) return ""
  return [
    heading,
    "以下是压缩前的历史用户消息。后续用户消息覆盖先前冲突的要求，已完成的任务无需重复执行。",
    ...originals.map((item, index) => `### 用户消息 ${index + 1}\n${item.text}`),
  ].join("\n\n")
}

/**
 * 将原文放到摘要前面，保留用户角色及原生压缩数据。
 */
function inject(event: SessionContext, checkpointID: string | null, prefix: string) {
  if (!checkpointID || !prefix) return
  const index = event.messages.findIndex(message => message.id === checkpointID)
  const checkpoint = event.messages[index]
  const part = checkpoint?.content[0]
  if (checkpoint?.role === "user" && part?.type === "text" && part.text.startsWith("<conversation-checkpoint>")) {
    const note = part.text.includes("<recent-context>") ? summaryReminder : reminder
    event.messages[index] = {
      ...checkpoint,
      content: [{ ...part, text: `${prefix}\n\n${part.text}\n\n${note}` }, ...checkpoint.content.slice(1)],
    }
    return
  }

  // 原生压缩可能直接回放提供商返回的窗口，不改写加密内容。
  if (!event.messages.some(message => message.content.some(item => item.type === "compaction"))) return
  const text = `${prefix}\n\n${reminder}`
  const first = event.messages[0]?.content[0]
  if (first?.type !== "text" || first.text !== text) event.messages.unshift({ role: "user", content: [{ type: "text", text }] })
}

/**
 * 为压缩和临时生成请求只读复用已有检查点的冻结快照。
 */
async function reuseFrozen(ctx: Plugin.Context, event: SessionContext, cached?: CachedSnapshot) {
  const native = nativeWindow(event.messages)
  let checkpointID: string | undefined
  if (native) {
    if (cached?.nativeID === native.id) return inject(event, cached.checkpointID, cached.prefix)

    // 原生窗口可能没有存储消息 ID，重载后先核对实际回放的窗口。
    const history = await ctx.session.context({ sessionID: event.sessionID })
    const checkpoint = history.find(message => message.type === "compaction" && message.status === "completed")
    if (checkpoint?.type !== "compaction" || checkpoint.status !== "completed") return
    checkpointID = nativeWindow(checkpoint.native?.messages)?.id === native.id ? checkpoint.id : native.id
  } else {
    // 后台预压缩可能只包含历史前半段，不能用整组用户消息 ID 匹配缓存。
    const checkpoint = event.messages.find(message => message.role === "user" && message.content[0]?.type === "text" && message.content[0].text.startsWith("<conversation-checkpoint>"))
    checkpointID = checkpoint?.id
    if (!checkpointID) return
    if (cached?.checkpointID === checkpointID) return inject(event, checkpointID, cached.prefix)
  }

  const frozen = await readFrozen(event.sessionID, checkpointID)
  if (frozen) inject(event, checkpointID, format(frozen))
}

/**
 * 按会话保存用户原文，主对话、压缩和临时生成请求共享冻结快照。
 */
export default Plugin.define({
  id: "keep-user-messages",
  /**
   * 注册请求钩子及会话清理监听。
   */
  async setup(ctx) {
    const cache = new Map<string, CachedSnapshot>()
    await ctx.session.hook("context", async event => {
      const { sessionID } = event

      // 同一轮工具调用和重试复用快照，不反复加载历史或写盘。
      const native = nativeWindow(event.messages)
      const userIDs = event.messages.filter(message => message.role === "user" && message.id).map(message => message.id)
      const key = JSON.stringify([native?.id, userIDs])
      let entry = cache.get(sessionID)
      if (!entry || entry.key !== key) {
        try {
          const archive = await snapshot(ctx, event, native)
          const prefix = format(archive.messages.slice(0, archive.frozenCount))
          entry = { key, checkpointID: archive.checkpointID, nativeID: native?.id, prefix }
          await save(archive)
          if (cache.size >= 32 && !cache.has(sessionID)) cache.delete(cache.keys().next().value!)
          cache.set(sessionID, entry)
        } catch {
          // 不把包含用户原文的子进程输出写进错误日志。
          console.warn(`[keep-user-messages] ${sessionID} 原文同步失败，下次请求重试`)
          if (entry?.key !== key) return
        }
      }
      inject(event, entry.checkpointID, entry.prefix)
    })

    await ctx.session.hook("compaction", async event => {
      if (event.result) return
      try {
        await reuseFrozen(ctx, event, cache.get(event.sessionID))
      } catch {
        console.warn(`[keep-user-messages] ${event.sessionID} 快照读取失败，继续内置压缩`)
      }
    })

    // 临时提示词不参与存档，只复用主请求已冻结的原文。
    await ctx.session.hook("generate", async event => {
      try {
        await reuseFrozen(ctx, event, cache.get(event.sessionID))
      } catch {
        console.warn(`[keep-user-messages] ${event.sessionID} 快照读取失败，继续临时生成`)
      }
    })

    const controller = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal })) {
        const { sessionID } = event.data
        cache.delete(sessionID)
        try {
          await rm(archiveFile(sessionID), { force: true })
        } catch {
          console.warn(`[keep-user-messages] ${sessionID} 原文文件清理失败`)
        }
      }
    })().catch(() => {
      if (!controller.signal.aborted) console.warn("[keep-user-messages] 会话清理监听已停止")
    })
    return () => controller.abort()
  },
})
