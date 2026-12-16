// Streams that survive the network: SSE keep-alive comments while the model is silent, and (opt-in) recording a run's
// UI message stream in the database so a client that lost it can resume (`GET <name>/chat/<conversationId>/stream`,
// what `useChat({ resume: true })` requests).
import type { GhuriContext } from '@ghuri/core'
import { createUIMessageStreamResponse, type UIMessageChunk } from 'ai'
import { ConversationTurn, StreamChunk } from './models'
import { agentsSettings } from './settings'
import { inContext } from './tools/execute'
import type { TurnLease } from './turns'

/** Default of `AGENTS.STREAM_KEEPALIVE`: a comment after this many ms without output. */
export const DEFAULT_KEEPALIVE_MS = 15_000

/** How often a recorded stream is written to the database, and how often a resumed one polls for more. */
export const STREAM_FLUSH_MS = 250
export const STREAM_POLL_MS = 300

/** A resumed stream whose run finished without its last chunk (it died) ends after this long without new chunks. */
const ORPHAN_STREAM_MS = 5_000

const KEEPALIVE = new TextEncoder().encode(': keep-alive\n\n')

/**
 * `body` with an SSE comment (`: keep-alive`) whenever it was silent for `ms`, so proxies and load balancers that cut
 * idle connections (Cloudflare closes them after 100 seconds) keep it open while the model thinks or a tool runs.
 * SSE clients, the AI SDK's included, ignore comments. `ms` 0 / false: `body` as it is.
 */
export function withKeepAlive(
  body: ReadableStream<Uint8Array>,
  ms: number | false | undefined,
): ReadableStream<Uint8Array> {
  if (!ms || ms <= 0) return body
  const reader = body.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  let open = true
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const arm = () => {
        clearTimeout(timer)
        timer = setTimeout(() => {
          if (!open) return
          try {
            controller.enqueue(KEEPALIVE)
            arm()
          } catch {
            open = false
          }
        }, ms)
      }
      arm()
      ;(async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            controller.enqueue(value)
            arm()
          }
          open = false
          controller.close()
        } catch (err) {
          open = false
          try {
            controller.error(err)
          } catch {}
        } finally {
          clearTimeout(timer)
        }
      })()
    },
    cancel(reason) {
      open = false
      clearTimeout(timer)
      return reader.cancel(reason)
    },
  })
}

/**
 * Write a run's UI chunks to `StreamChunk` as they come (one row every `STREAM_FLUSH_MS` at most), then a `last` row.
 * Runs on its own branch of the stream, so it goes on when the client that asked disconnects. Never throws.
 */
export async function recordStream(
  stream: ReadableStream<UIMessageChunk>,
  opts: { conversationId: string; runId: string; turn: TurnLease; ghuri?: GhuriContext },
): Promise<void> {
  const reader = stream.getReader()
  let seq = 0
  let buffer: UIMessageChunk[] = []
  let writing: Promise<void> = Promise.resolve()
  let failed = false
  const write = (last: boolean) => {
    if (failed || (!buffer.length && !last)) return writing
    const data = JSON.stringify(buffer)
    buffer = []
    const row = { conversation: opts.conversationId, runId: opts.runId, seq: seq++, data, last }
    writing = writing.then(() =>
      inContext(opts.ghuri, async () => {
        await StreamChunk.objects.create(row as any)
      }).catch((err) => {
        failed = true
        console.warn(`[ghuri] recording the stream of run ${opts.runId} failed: ${String(err)}`)
      }),
    )
    return writing
  }
  const timer = setInterval(() => void write(false), STREAM_FLUSH_MS)
  ;(timer as { unref?: () => void }).unref?.()
  try {
    await inContext(opts.ghuri, () => opts.turn.markResumable())
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer.push(value)
    }
  } catch {
    // The run's stream failed: what was recorded stays, and the last row closes it.
  } finally {
    clearInterval(timer)
    await write(true)
  }
}

/**
 * The recorded UI chunks of `runId`, from the first, then the new ones as the run writes them, until its `last` row
 * (or, for a run that died, until its turn ended and nothing new came for a while).
 */
export function followStream(
  conversationId: string,
  runId: string,
  opts: { ghuri?: GhuriContext } = {},
): ReadableStream<UIMessageChunk> {
  let next = 0
  let cancelled = false
  let quietSince = Date.now()
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      while (!cancelled) {
        const rows: StreamChunk[] = await inContext(opts.ghuri, async () =>
          StreamChunk.objects.filter({ conversation: conversationId, runId, seq__gte: next }).orderBy('seq'),
        )
        let delivered = false
        for (const row of rows) {
          if (row.seq !== next) break // a gap: an earlier row is still being written, read on from it next poll
          for (const chunk of JSON.parse(row.data) as UIMessageChunk[]) controller.enqueue(chunk)
          next++
          delivered = true
          if (row.last) {
            controller.close()
            return
          }
        }
        if (delivered) {
          // pull() returns only after delivering something: the stream calls it again when the reader wants more.
          quietSince = Date.now()
          return
        }
        const turn = (await inContext(opts.ghuri, async () =>
          ConversationTurn.objects.filter({ conversation: conversationId }).first(),
        )) as ConversationTurn | null
        const ended =
          !turn ||
          String(turn.runId) !== runId ||
          turn.finishedAt !== null ||
          new Date(turn.expiresAt).getTime() <= Date.now()
        if (ended && Date.now() - quietSince > ORPHAN_STREAM_MS) {
          controller.close()
          return
        }
        await sleep(STREAM_POLL_MS)
      }
    },
    cancel() {
      cancelled = true
    },
  })
}

/** An SSE response of UI message chunks with keep-alive comments (`AGENTS.STREAM_KEEPALIVE`). */
export function uiStreamResponse(
  stream: ReadableStream<UIMessageChunk>,
  init: { status?: number; headers?: Record<string, string>; keepAlive?: number | false } = {},
): Response {
  const res = createUIMessageStreamResponse({ status: init.status, headers: init.headers, stream })
  const ms =
    init.keepAlive !== undefined
      ? init.keepAlive
      : (agentsSettings().STREAM_KEEPALIVE ?? DEFAULT_KEEPALIVE_MS)
  if (!res.body || !ms) return res
  return new Response(withKeepAlive(res.body, ms), {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
}
