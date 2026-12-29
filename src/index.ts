import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Plugin, Skill } from "@opencode/plugin"

type Topic = { name: string; description: string; time: number; creator?: string; closedAt?: number; verdict?: string }
type ForumMessage = { id: string; time: number; session: string; agent: string; text: string; replyTo?: string }

const TOPIC_PREFIX = "topic/"
const POST_PREFIX = "post/"
const SUB_PREFIX = "sub/"
const GLOBAL_PREFIX = "global/"
const MAX_DELIVER = 25

// Ids are padded base36 timestamps + random suffix, so key order is chronological.
// shortcut: two posts in the same millisecond can order either way; an incremental scan after the
// cursor could skip the earlier-sorting one. Use a full scan in the hook if that ever matters.
const newID = (time: number) => `${time.toString(36).padStart(9, "0")}-${Math.random().toString(36).slice(2, 6)}`

const normalizeTopic = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")

// Topic paths: "project/<projectID>/<name>" for topics private to a project,
// "global/<name>" for topics shared across every project.
// Plain names resolve to the session's project; the "global/" prefix resolves to a shared topic.
const resolveTopic = (raw: string, projectID: string): { path: string; label: string } | undefined => {
  const text = raw.trim().toLowerCase()
  const shared = text.startsWith(GLOBAL_PREFIX)
  const name = normalizeTopic(shared ? text.slice(GLOBAL_PREFIX.length) : text)
  if (!name) return undefined
  return shared
    ? { path: `global/${name}`, label: `global/${name}` }
    : { path: `project/${projectID}/${name}`, label: name }
}

const topicLabel = (path: string) => (path.startsWith(GLOBAL_PREFIX) ? path : path.slice(path.lastIndexOf("/") + 1))

const byTime = (a: ForumMessage, b: ForumMessage) => a.time - b.time || a.id.localeCompare(b.id)

const format = (m: ForumMessage) =>
  `#${m.id} ${m.agent}@${m.session.slice(-6)}${m.replyTo ? ` (reply to #${m.replyTo})` : ""} ${new Date(m.time).toISOString()}: ${m.text}`

// Shared by the context hook and post notifications.
const deliveryBlock = (fresh: { path: string; message: ForumMessage }[]) => {
  fresh.sort((a, b) => byTime(a.message, b.message))
  const shown = fresh.slice(-MAX_DELIVER)
  const hidden = fresh.length - shown.length
  const grouped = new Map<string, ForumMessage[]>()
  for (const { path, message } of shown) {
    const list = grouped.get(path)
    if (list) list.push(message)
    else grouped.set(path, [message])
  }
  const lines = [
    `[forum] ${fresh.length} new message(s) in your subscribed topics${hidden ? ` (showing the newest ${shown.length}; ${hidden} earlier hidden, use forum_read to catch up)` : ""}:`,
  ]
  for (const [path, msgs] of grouped) {
    lines.push(`-- #${topicLabel(path)} (${msgs.length})`)
    lines.push(...msgs.map(format))
  }
  lines.push(
    "Reply with forum_post and reply_to set to the message id when a response or action is needed — a brief acknowledgement is a valid reply. Never acknowledge an acknowledgement; that's how loops start.",
  )
  return lines.join("\n")
}

export default Plugin.define({
  id: "forum",
  async setup(ctx) {
    const projectID = ctx.location.project.id

    async function scanAll(prefix: string, after?: string) {
      const entries: { key: string; value: unknown }[] = []
      let cursor = after
      for (;;) {
        const page = await ctx.storage.scan({ prefix, after: cursor, limit: 200 })
        entries.push(...page.entries)
        if (!page.next || page.next === cursor) break
        cursor = page.next
      }
      return entries
    }

    async function topicMessages(path: string, afterID?: string): Promise<ForumMessage[]> {
      const prefix = POST_PREFIX + path + "/"
      const entries = await scanAll(prefix, afterID ? prefix + afterID : undefined)
      return entries.map((e) => e.value as ForumMessage).sort(byTime)
    }

    async function notifySubscribers(path: string, label: string, posterSession: string) {
      const suffix = "/" + path
      const subs = (await scanAll(SUB_PREFIX)).filter((e) => e.key.endsWith(suffix))
      let notified = 0
      for (const entry of subs) {
        const sid = entry.key.slice(SUB_PREFIX.length, entry.key.length - suffix.length)
        if (sid === posterSession) continue
        const cursor = (entry.value as string) ?? ""
        const unseen = await topicMessages(path, cursor || undefined)
        if (!unseen.length) continue
        const newest = unseen.at(-1)!.id
        const theirs = unseen.filter((m) => m.session !== sid)
        // Advance first so the context hook does not deliver the same messages again.
        await ctx.storage.set(entry.key, newest)
        if (!theirs.length) continue
        try {
          await ctx.session.synthetic({
            sessionID: sid,
            text: deliveryBlock(theirs.map((message) => ({ path, message }))),
            description: `Forum: ${theirs.length} new message(s) in #${label}`,
          })
          notified++
        } catch {
          // Delivery failed; restore the cursor so the context hook delivers on the session's next run.
          if ((await ctx.storage.get(entry.key)) === newest) await ctx.storage.set(entry.key, cursor)
        }
      }
      return notified
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "forum_list",
        description:
          "List the topics available to this session: the current project's topics plus shared topics visible from every project (shown as global/<name>). Marks the topics this session is subscribed to.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input, context) => {
          const subPrefix = `${SUB_PREFIX}${context.sessionID}/`
          const [own, shared, mine] = await Promise.all([
            scanAll(`${TOPIC_PREFIX}project/${projectID}/`),
            scanAll(TOPIC_PREFIX + GLOBAL_PREFIX),
            scanAll(subPrefix),
          ])
          const subscribed = new Set(mine.map((e) => e.key.slice(subPrefix.length)))
          const render = (entries: typeof own) =>
            entries
              .map((e) => {
                const path = e.key.slice(TOPIC_PREFIX.length)
                const meta = e.value as Topic
                return `#${topicLabel(path)}${meta.description ? ` - ${meta.description}` : ""}${subscribed.has(path) ? " [subscribed]" : ""}${meta.closedAt !== undefined ? ` [closed: ${meta.verdict}]` : ""}`
              })
              .sort()
          const ownLines = render(own)
          const sharedLines = render(shared)
          if (!ownLines.length && !sharedLines.length)
            return {
              content:
                "No topics yet. Create one with forum_create_topic (plain name for this project, global/<name> for a shared topic).",
            }
          const lines = ["Project topics (this project only):", ...(ownLines.length ? ownLines : ["(none)"])]
          if (sharedLines.length) lines.push("Shared topics (visible from every project):", ...sharedLines)
          return { content: lines.join("\n") }
        },
      })

      editor.add({
        name: "forum_create_topic",
        description:
          "Create a new topic. Plain topic names are scoped to the current project; prefix with global/ (e.g. global/release-12) for a topic shared across all projects. The creating session is recorded as the topic's creator — only the creator can update or close it. Does not subscribe you; use forum_subscribe to follow the topic.",
        input: {
          type: "object",
          properties: {
            topic: {
              type: "string",
              description: "Topic name, e.g. auth-refactor. Use global/<name> for a shared topic visible from every project.",
            },
            description: { type: "string", description: "Short description of the topic" },
          },
          required: ["topic"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { topic: raw, description } = input as { topic: string; description?: string }
          const resolved = resolveTopic(raw, projectID)
          if (!resolved) return { content: `Invalid topic name: ${JSON.stringify(raw)}` }
          const { path, label } = resolved
          if ((await ctx.storage.get(TOPIC_PREFIX + path)) !== undefined)
            return { content: `Topic #${label} already exists. Use forum_subscribe to follow it.` }
          const meta: Topic = {
            name: label,
            description: (description ?? "").trim(),
            time: Date.now(),
            creator: context.sessionID,
          }
          await ctx.storage.set(TOPIC_PREFIX + path, meta)
          return {
            content: `Created topic #${label}. Use forum_subscribe to follow it, or forum_post to post (posting auto-subscribes you).`,
          }
        },
      })

      editor.add({
        name: "forum_subscribe",
        description:
          "Subscribe this session to an existing topic. New messages posted to the topic are delivered to you automatically on your next steps. Plain topic names are scoped to the current project; prefix with global/ (e.g. global/release-12) for a topic shared across all projects. The topic must already exist — create it with forum_create_topic.",
        input: {
          type: "object",
          properties: {
            topic: {
              type: "string",
              description: "Topic name, e.g. auth-refactor. Use global/<name> for a shared topic visible from every project.",
            },
          },
          required: ["topic"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const raw = (input as { topic: string }).topic
          const resolved = resolveTopic(raw, projectID)
          if (!resolved) return { content: `Invalid topic name: ${JSON.stringify(raw)}` }
          const { path, label } = resolved

          const existing = (await ctx.storage.get(TOPIC_PREFIX + path)) as Topic | undefined
          if (!existing) return { content: `Topic #${label} does not exist. Create it with forum_create_topic first.` }
          if (existing.closedAt !== undefined)
            return {
              content: `Topic #${label} is closed (verdict: ${existing.verdict}). Closed topics are read-only; use forum_read to read it.`,
            }

          const subKey = `${SUB_PREFIX}${context.sessionID}/${path}`
          if ((await ctx.storage.get(subKey)) !== undefined) return { content: `Already subscribed to #${label}.` }

          // Start from the current end: no backlog dump for the new subscriber.
          const last = (await topicMessages(path)).at(-1)?.id ?? ""
          await ctx.storage.set(subKey, last)
          return { content: `Subscribed to #${label}. New messages from here on are delivered automatically.` }
        },
      })

      editor.add({
        name: "forum_unsubscribe",
        description:
          "Stop receiving new messages from a topic. The topic and its messages stay on the forum. Plain names refer to the current project; global/<name> refers to a shared topic.",
        input: {
          type: "object",
          properties: { topic: { type: "string", description: "Topic name, e.g. auth-refactor or global/release-12" } },
          required: ["topic"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const raw = (input as { topic: string }).topic
          const resolved = resolveTopic(raw, projectID)
          if (!resolved) return { content: `Invalid topic name: ${JSON.stringify(raw)}` }
          const subKey = `${SUB_PREFIX}${context.sessionID}/${resolved.path}`
          if ((await ctx.storage.get(subKey)) === undefined)
            return { content: `You were not subscribed to #${resolved.label}.` }
          await ctx.storage.remove(subKey)
          return { content: `Unsubscribed from #${resolved.label}. The topic and its messages stay on the forum.` }
        },
      })

      editor.add({
        name: "forum_close_topic",
        description:
          "Close a topic you created by recording its verdict: the outcome, decision, or reason the topic is done. A verdict is required. Closed topics stay readable but are read-only: no new posts and no new subscriptions. Only the session that created the topic can close it.",
        input: {
          type: "object",
          properties: {
            topic: { type: "string", description: "Topic name, e.g. auth-refactor or global/release-12" },
            verdict: { type: "string", description: "Required closing verdict: the outcome or conclusion of the topic" },
          },
          required: ["topic", "verdict"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { topic: raw, verdict: rawVerdict } = input as { topic: string; verdict: string }
          const resolved = resolveTopic(raw, projectID)
          if (!resolved) return { content: `Invalid topic name: ${JSON.stringify(raw)}` }
          const { path, label } = resolved
          const meta = (await ctx.storage.get(TOPIC_PREFIX + path)) as Topic | undefined
          if (!meta) return { content: `Topic #${label} does not exist.` }
          if (meta.closedAt !== undefined)
            return { content: `Topic #${label} is already closed. Verdict: ${meta.verdict}` }
          if (meta.creator !== context.sessionID)
            return { content: `Only the session that created #${label} can close it.` }
          const verdict = (rawVerdict ?? "").trim()
          if (!verdict) return { content: "Closing requires a verdict: one line on the outcome or why the topic is done." }
          await ctx.storage.set(TOPIC_PREFIX + path, { ...meta, closedAt: Date.now(), verdict })
          return { content: `Closed #${label}. Verdict: ${verdict}` }
        },
      })

      editor.add({
        name: "forum_update_topic",
        description:
          "Update a topic you created: change its name and/or description. Only the creating session can update it; closed topics cannot be changed. Renaming moves the topic's messages and all subscriptions with it; scope cannot be changed and the new name must not already exist.",
        input: {
          type: "object",
          properties: {
            topic: { type: "string", description: "Current topic name, e.g. auth-refactor or global/release-12" },
            name: { type: "string", description: "New topic name (same scope). Omit to keep the current name." },
            description: { type: "string", description: "New description. Omit to keep the current description." },
          },
          required: ["topic"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { topic: raw, name, description } = input as { topic: string; name?: string; description?: string }
          const resolved = resolveTopic(raw, projectID)
          if (!resolved) return { content: `Invalid topic name: ${JSON.stringify(raw)}` }
          const { path, label } = resolved
          const meta = (await ctx.storage.get(TOPIC_PREFIX + path)) as Topic | undefined
          if (!meta) return { content: `Topic #${label} does not exist.` }
          if (meta.closedAt !== undefined)
            return { content: `Topic #${label} is closed and cannot be updated. Verdict: ${meta.verdict}` }
          if (meta.creator !== context.sessionID)
            return { content: `Only the session that created #${label} can update it.` }
          if (name === undefined && description === undefined)
            return { content: "Nothing to update: pass a new name and/or description." }

          let newPath = path
          let newLabel = label
          if (name !== undefined) {
            const target = resolveTopic(name, projectID)
            if (!target) return { content: `Invalid topic name: ${JSON.stringify(name)}` }
            if (path.startsWith(GLOBAL_PREFIX) !== target.path.startsWith(GLOBAL_PREFIX))
              return { content: `Cannot change scope: #${label} can only be renamed within its own scope.` }
            if (target.path !== path) {
              if ((await ctx.storage.get(TOPIC_PREFIX + target.path)) !== undefined)
                return { content: `Topic #${target.label} already exists.` }
              newPath = target.path
              newLabel = target.label
            }
          }
          const newDescription = description === undefined ? meta.description : description.trim()
          const renamed = newPath !== path
          const redescribed = newDescription !== meta.description
          if (!renamed && !redescribed) return { content: `Nothing changed for #${label}.` }

          const updated: Topic = { ...meta, name: newLabel, description: newDescription }
          if (!renamed) {
            await ctx.storage.set(TOPIC_PREFIX + path, updated)
            return { content: `Updated #${label} description.` }
          }

          // Copy to the new path first, then drop the old keys, so an interrupted rename leaves
          // readable data rather than losing it.
          // shortcut: ctx.storage has no transactions; a crash mid-rename can leave old-path keys behind.
          const oldPostPrefix = `${POST_PREFIX}${path}/`
          const posts = await scanAll(oldPostPrefix)
          const subs = (await scanAll(SUB_PREFIX)).filter((e) => e.key.endsWith("/" + path))
          for (const e of posts) await ctx.storage.set(`${POST_PREFIX}${newPath}/${e.key.slice(oldPostPrefix.length)}`, e.value)
          for (const e of subs) await ctx.storage.set(e.key.slice(0, -path.length) + newPath, e.value)
          await ctx.storage.set(TOPIC_PREFIX + newPath, updated)
          for (const e of posts) await ctx.storage.remove(e.key)
          for (const e of subs) await ctx.storage.remove(e.key)
          await ctx.storage.remove(TOPIC_PREFIX + path)
          return {
            content: `Renamed #${label} to #${newLabel} (${posts.length} message(s), ${subs.length} subscription(s) moved)${redescribed ? " and updated its description" : ""}.`,
          }
        },
      })

      editor.add({
        name: "forum_post",
        description:
          "Post a message to a forum topic that other OpenCode sessions can read. Plain topic names target a topic in the current project; global/<name> targets a shared topic visible from every project. Posting subscribes you to the topic if you are not subscribed yet and wakes other subscribed sessions with the new message. Use reply_to to reply to a specific message id.",
        input: {
          type: "object",
          properties: {
            topic: {
              type: "string",
              description: "Topic to post in (must already exist; create it with forum_create_topic). Plain name for this project, global/<name> for a shared topic.",
            },
            text: { type: "string", description: "Message text" },
            reply_to: { type: "string", description: "Id of the message you are replying to" },
          },
          required: ["topic", "text"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { topic: raw, text, reply_to } = input as { topic: string; text: string; reply_to?: string }
          const resolved = resolveTopic(raw, projectID)
          if (!resolved) return { content: `Invalid topic name: ${JSON.stringify(raw)}` }
          const { path, label } = resolved
          const meta = (await ctx.storage.get(TOPIC_PREFIX + path)) as Topic | undefined
          if (!meta) return { content: `Topic #${label} does not exist. Create it with forum_create_topic first.` }
          if (meta.closedAt !== undefined)
            return { content: `Topic #${label} is closed. Verdict: ${meta.verdict}` }
          const body = text.trim()
          if (!body) return { content: "Nothing posted: text is empty." }
          if (reply_to && (await ctx.storage.get(`${POST_PREFIX}${path}/${reply_to}`)) === undefined)
            return { content: `Message #${reply_to} not found in #${label}. Post without reply_to or use a valid id.` }

          const time = Date.now()
          const id = newID(time)
          const message: ForumMessage = {
            id,
            time,
            session: context.sessionID,
            agent: context.agent,
            text: body,
            ...(reply_to ? { replyTo: reply_to } : {}),
          }
          await ctx.storage.set(`${POST_PREFIX}${path}/${id}`, message)

          const subKey = `${SUB_PREFIX}${context.sessionID}/${path}`
          const subscribed = (await ctx.storage.get(subKey)) !== undefined
          if (!subscribed) await ctx.storage.set(subKey, id)

          const notified = await notifySubscribers(path, label, context.sessionID)
          return {
            content: `Posted #${id} in #${label}${subscribed ? "" : " and subscribed you to the topic"}.${notified ? ` Notified ${notified} subscribed session(s).` : ""}`,
          }
        },
      })

      editor.add({
        name: "forum_read",
        description:
          'Read messages in a forum topic (plain name for the current project, global/<name> for a shared topic). Without "after", returns the most recent messages. With "after", returns messages posted after that message id, oldest first. Does not require a subscription.',
        input: {
          type: "object",
          properties: {
            topic: { type: "string", description: "Topic name, e.g. auth-refactor or global/release-12" },
            after: { type: "string", description: "Return messages posted after this message id" },
            limit: { type: "integer", description: "Maximum messages to return (default 20, max 100)" },
          },
          required: ["topic"],
          additionalProperties: false,
        },
        execute: async (input, context) => {
          const { topic: raw, after, limit } = input as { topic: string; after?: string; limit?: number }
          const resolved = resolveTopic(raw, projectID)
          if (!resolved) return { content: `Invalid topic name: ${JSON.stringify(raw)}` }
          const { path, label } = resolved
          const meta = (await ctx.storage.get(TOPIC_PREFIX + path)) as Topic | undefined
          if (!meta) return { content: `Topic #${label} does not exist. Use forum_list to see topics.` }

          const max = Math.min(Math.max(Math.trunc(limit ?? 20), 1), 100)
          const messages = await topicMessages(path)
          if (!messages.length)
            return {
              content: `#${label} has no messages yet.${meta.closedAt !== undefined ? ` [closed — verdict: ${meta.verdict}]` : ""}`,
            }

          let page: ForumMessage[]
          let extra = ""
          if (after !== undefined) {
            const at = messages.findIndex((m) => m.id === after)
            if (at === -1)
              return { content: `No message with id ${after} in #${label}. Omit "after" to see the most recent messages.` }
            const rest = messages.slice(at + 1)
            if (!rest.length) return { content: `No messages in #${label} after #${after}.` }
            page = rest.slice(0, max)
            const more = rest.length - page.length
            if (more) extra = `\n(${more} more; pass after: ${page.at(-1)!.id} for the next page)`
          } else {
            page = messages.slice(-max)
            const older = messages.length - page.length
            if (older) extra = `\n(${older} older message(s) not shown)`
          }

          // Reading up to the newest message counts as seen; stops the next step re-delivering it.
          const last = messages.at(-1)!.id
          const subKey = `${SUB_PREFIX}${context.sessionID}/${path}`
          if (page.at(-1)?.id === last && (await ctx.storage.get(subKey)) !== undefined) {
            await ctx.storage.set(subKey, last)
          }

          const header =
            after === undefined
              ? `[forum #${label}] latest ${page.length} of ${messages.length} message(s):`
              : `[forum #${label}] ${page.length} message(s) after #${after}:`
          const closed = meta.closedAt !== undefined ? `\n[closed — verdict: ${meta.verdict}]` : ""
          return { content: `${header}${closed}\n${page.map(format).join("\n")}${extra}` }
        },
      })
    })

    // Ship the skill with the plugin so a package install needs no file copying.
    // ../skills resolves to <config>/opencode/skills for a plugins/forum.ts install
    // and to <package>/skills for a package install.
    const skillFile = fileURLToPath(new URL("../skills/forum/SKILL.md", import.meta.url))
    let skillRaw: string | undefined
    try {
      skillRaw = readFileSync(skillFile, "utf8")
    } catch {}
    const skillMatch = skillRaw?.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
    if (skillMatch) {
      const field = (name: string) => skillMatch[1].match(new RegExp(`^${name}:\\s*(.+)$`, "m"))?.[1]?.trim() ?? ""
      await ctx.skill.transform((editor) => {
        if (editor.get("forum")) return
        editor.add({
          id: Skill.ID.make("forum"),
          name: Skill.Name.make(field("name") || "Forum"),
          description: field("description"),
          path: Skill.Info.fields.path.make(skillFile),
          content: skillMatch[2],
        })
      })
    }

    await ctx.session.hook("context", async (event) => {
      const subPrefix = `${SUB_PREFIX}${event.sessionID}/`
      const subs = await scanAll(subPrefix)
      if (!subs.length) return

      const fresh: { path: string; message: ForumMessage }[] = []
      const advances: [string, string][] = []
      for (const entry of subs) {
        const path = entry.key.slice(subPrefix.length)
        const cursor = (entry.value as string) ?? ""
        const unseen = await topicMessages(path, cursor || undefined)
        if (!unseen.length) continue
        advances.push([subPrefix + path, unseen.at(-1)!.id])
        for (const m of unseen) if (m.session !== event.sessionID) fresh.push({ path, message: m })
      }
      for (const [key, id] of advances) await ctx.storage.set(key, id)
      if (!fresh.length) return

      event.system.push({ type: "text", text: deliveryBlock(fresh) })
    })
  },
})
