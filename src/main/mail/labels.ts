import { getDb, tx } from '../db'
import { emit } from '../events'
import { getAccount } from '../accounts/store'
import { inMailbox, withImap } from './imap'
import { describeError } from './sync'
import { isOffline } from './queue'
import { markInFlight } from './actions'

/** Thunderbird's tags, so labels picked by those names stay compatible with it. */
const THUNDERBIRD_KEYWORD: Record<string, string> = {
  important: '$label1',
  travail: '$label2',
  personnel: '$label3',
  'à faire': '$label4',
  'plus tard': '$label5'
}

/** IMAP keywords are atoms: no spaces or special characters. */
function keywordFor(label: string): string {
  return (
    THUNDERBIRD_KEYWORD[label.toLowerCase()] ??
    label
      .trim()
      .replace(/\s+/g, '_')
      .replace(/[(){}%*"\\\]]/g, '')
  )
}

function isGmail(accountId: string): boolean {
  const a = getAccount(accountId)
  return a.kind === 'google' || /(^|\.)gmail\.com$|googlemail\.com$/i.test(a.imapHost)
}

/** Labels to offer for an account: those already on its mail, plus Gmail's own label folders. */
export function knownLabels(accountId: string): string[] {
  const db = getDb()
  const used = (
    db.prepare(`SELECT DISTINCT j.value AS label FROM messages m, json_each(m.labels) j WHERE m.account_id = ?`).all(accountId) as { label: string }[]
  ).map((r) => r.label)
  const folders = isGmail(accountId)
    ? (db.prepare(`SELECT path FROM folders WHERE account_id = ? AND role IS NULL`).all(accountId) as { path: string }[]).map((r) => r.path)
    : []
  return [...new Set([...folders, ...used])].toSorted((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }))
}

/**
 * Adds and removes labels on every message of a conversation: Gmail labels (X-GM-LABELS, created
 * on the fly) on Gmail, keywords elsewhere. Shown at once; put back if the server refuses.
 */
export async function setThreadLabels(accountId: string, threadId: string, add: string[], remove: string[]): Promise<void> {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT m.id, m.uid, m.labels, m.message_id_header, f.path FROM messages m JOIN folders f ON f.id = m.folder_id
       WHERE m.account_id = ? AND m.thread_id = ?`
    )
    .all(accountId, threadId) as { id: string; uid: number; labels: string; message_id_header: string | null; path: string }[]
  if (!rows.length || (!add.length && !remove.length)) return
  const update = db.prepare('UPDATE messages SET labels = ? WHERE id = ?')
  const apply = (labelsOf: (r: (typeof rows)[number]) => string): void => {
    tx(() => {
      for (const r of rows) update.run(labelsOf(r), r.id)
    })
    emit('mail:changed', { accountId })
  }
  const drop = new Set(remove.map((l) => l.toLowerCase()))
  apply((r) => {
    const next = (JSON.parse(r.labels) as string[]).filter((l) => !drop.has(l.toLowerCase()))
    for (const l of add) if (!next.some((x) => x.toLowerCase() === l.toLowerCase())) next.push(l)
    return JSON.stringify(next)
  })

  // A sync reading these folders meanwhile still sees the old labels: it must not put them back.
  const ids = rows.map((r) => r.id)
  markInFlight(ids, 1)
  try {
    await withImap(getAccount(accountId), async (client) => {
      const gmail = client.capabilities.has('X-GM-EXT-1')
      const names = (list: string[]): string[] => (gmail ? list : list.map(keywordFor))
      // Gmail labels belong to the message, not to the folder it was seen in: one copy of each message is
      // enough, but every message of the conversation needs one, wherever it lives (Inbox, Sent, a label).
      const done = new Set<string>()
      for (const [path, inFolder] of Map.groupBy(rows, (r) => r.path)) {
        const todo = gmail ? inFolder.filter((r) => !done.has(r.message_id_header ?? r.id)) : inFolder
        if (!todo.length) continue
        await inMailbox(client, path, async () => {
          const uids = todo.map((r) => r.uid)
          const options = { uid: true, useLabels: gmail }
          // imapflow reports a label it could not send (a keyword the server can't hold) only by returning false.
          const added = !add.length || (await client.messageFlagsAdd(uids, names(add), options))
          const removed = !remove.length || (await client.messageFlagsRemove(uids, names(remove), options))
          if (!added || !removed) throw new Error('Le serveur n’accepte pas ce libellé.')
        })
        if (gmail) for (const r of todo) done.add(r.message_id_header ?? r.id)
      }
    })
  } catch (err) {
    apply((r) => r.labels)
    if (isOffline(err)) throw new Error('Hors ligne : les libellés n’ont pas pu être modifiés.', { cause: err })
    throw new Error(describeError(err), { cause: err })
  } finally {
    markInFlight(ids, -1)
  }
}
