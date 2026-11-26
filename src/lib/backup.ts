/**
 * Backup do site em JSON — exporta/importa TODOS os dados do Firestore:
 * usuários, tarefas, configurações (kanban, marca, funções, links rápidos)
 * e gamificação (settings global, ícones, perfis com events/achievements).
 *
 * Os Timestamps do Firestore são serializados com marcadores
 * (`__mktTs`/`__mktDate`) e revividos como Timestamp/Date na importação,
 * garantindo round-trip exato.
 */
import { db } from '@/lib/firebaseClient'
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  Timestamp,
  type Firestore,
} from 'firebase/firestore'

export const BACKUP_APP = 'mktflow'
export const BACKUP_SCHEMA_VERSION = 1

const TS_MARK = '__mktTs'
const DATE_MARK = '__mktDate'

/** Documento serializado (id + dados com marcadores de data). */
export interface BackupDoc {
  id: string
  data: Record<string, unknown>
}

/** Usuário de gamificação com suas subcoleções. */
export interface BackupGamificationUser {
  id: string
  data: Record<string, unknown>
  events: BackupDoc[]
  achievements: BackupDoc[]
}

export interface BackupCounts {
  users: number
  tasks: number
  gamificationUsers: number
  events: number
  achievements: number
  icons: number
}

export interface MktFlowBackup {
  app: typeof BACKUP_APP
  schemaVersion: number
  exportedAt: string
  counts: BackupCounts
  users: BackupDoc[]
  tasks: BackupDoc[]
  settings: {
    roles: Record<string, unknown> | null
    quickLinks: Record<string, unknown> | null
    quickLinkCategories: Record<string, unknown> | null
    kanban: Record<string, unknown> | null
    brand: Record<string, unknown> | null
  }
  gamification: {
    global: Record<string, unknown> | null
    icons: BackupDoc[]
    users: BackupGamificationUser[]
  }
}

export interface ImportResult extends BackupCounts {
  settingsDocs: number
}

// ===== Serialização =====

function serializeValue(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v
  if (v instanceof Timestamp) return { [TS_MARK]: [v.seconds, v.nanoseconds] }
  if (v instanceof Date) return { [DATE_MARK]: v.toISOString() }
  if (Array.isArray(v)) return v.map(serializeValue)
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val !== undefined) out[k] = serializeValue(val)
  }
  return out
}

function reviveValue(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(reviveValue)
  const obj = v as Record<string, unknown>
  const ts = obj[TS_MARK]
  if (Array.isArray(ts) && typeof ts[0] === 'number' && typeof ts[1] === 'number') {
    return new Timestamp(ts[0], ts[1])
  }
  const date = obj[DATE_MARK]
  if (typeof date === 'string') return new Date(date)
  const out: Record<string, unknown> = {}
  for (const [k, val] of Object.entries(obj)) out[k] = reviveValue(val)
  return out
}

// ===== Leitura =====

async function readCol(f: Firestore, path: string): Promise<BackupDoc[]> {
  const snap = await getDocs(collection(f, path))
  return snap.docs.map((d) => ({
    id: d.id,
    data: serializeValue(d.data()) as Record<string, unknown>,
  }))
}

async function readDoc(
  f: Firestore,
  path: string
): Promise<Record<string, unknown> | null> {
  const snap = await getDoc(doc(f, path))
  if (!snap.exists()) return null
  return serializeValue(snap.data()) as Record<string, unknown>
}

// ===== Escrita (substitui o que existe) =====

async function deleteCol(f: Firestore, path: string): Promise<void> {
  const snap = await getDocs(collection(f, path))
  await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)))
}

async function writeColReplace(
  f: Firestore,
  path: string,
  docs: BackupDoc[]
): Promise<void> {
  const keep = new Set(docs.map((d) => d.id))
  const existing = await getDocs(collection(f, path))
  await Promise.all(
    existing.docs.filter((d) => !keep.has(d.id)).map((d) => deleteDoc(d.ref))
  )
  await Promise.all(
    docs.map((d) => setDoc(doc(f, `${path}/${d.id}`), reviveValue(d.data) as Record<string, unknown>))
  )
}

async function writeDoc(
  f: Firestore,
  path: string,
  data: Record<string, unknown> | null
): Promise<void> {
  const ref = doc(f, path)
  if (data === null) {
    const snap = await getDoc(ref)
    if (snap.exists()) await deleteDoc(ref)
    return
  }
  await setDoc(ref, reviveValue(data) as Record<string, unknown>)
}

// ===== Export =====

export async function exportBackup(): Promise<MktFlowBackup> {
  const f = await db()

  const [
    users,
    tasks,
    roles,
    quickLinks,
    quickLinkCategories,
    kanban,
    brand,
    gGlobal,
    icons,
    gUsersRaw,
  ] = await Promise.all([
    readCol(f, 'users'),
    readCol(f, 'tasks'),
    readDoc(f, 'settings/roles'),
    readDoc(f, 'settings/quickLinks'),
    readDoc(f, 'settings/quickLinkCategories'),
    readDoc(f, 'settings/kanban'),
    readDoc(f, 'settings/brand'),
    readDoc(f, 'gamification_settings/global'),
    readCol(f, 'gamification_settings/global/icons'),
    readCol(f, 'gamification_users'),
  ])

  const gamUsers: BackupGamificationUser[] = await Promise.all(
    gUsersRaw.map(async (u) => {
      const [events, achievements] = await Promise.all([
        readCol(f, `gamification_users/${u.id}/events`),
        readCol(f, `gamification_users/${u.id}/achievements`),
      ])
      return { id: u.id, data: u.data, events, achievements }
    })
  )

  const counts: BackupCounts = {
    users: users.length,
    tasks: tasks.length,
    gamificationUsers: gamUsers.length,
    events: gamUsers.reduce((n, u) => n + u.events.length, 0),
    achievements: gamUsers.reduce((n, u) => n + u.achievements.length, 0),
    icons: icons.length,
  }

  return {
    app: BACKUP_APP,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    counts,
    users,
    tasks,
    settings: { roles, quickLinks, quickLinkCategories, kanban, brand },
    gamification: { global: gGlobal, icons, users: gamUsers },
  }
}

/** Baixa o backup como arquivo JSON no navegador. */
export function downloadBackup(backup: MktFlowBackup): void {
  const json = JSON.stringify(backup, null, 2)
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const day = (backup.exportedAt || '').slice(0, 10) || 'backup'
  a.href = url
  a.download = `mktflow-backup-${day}.json`
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Revogar tarde: revogar logo após o click cancela o download no Chrome.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

// ===== Import =====

/** Valida e retorna o backup do JSON (lança Error em PT-BR se inválido). */
export function parseBackup(json: string): MktFlowBackup {
  let raw: unknown
  try {
    raw = JSON.parse(json)
  } catch {
    throw new Error('Arquivo inválido: o conteúdo não é um JSON válido.')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Arquivo inválido: o JSON não é um objeto de backup.')
  }
  const b = raw as Partial<MktFlowBackup>
  if (b.app !== BACKUP_APP) {
    throw new Error('Arquivo não é um backup do MktFlow (campo "app" divergente).')
  }
  if (typeof b.schemaVersion !== 'number' || b.schemaVersion < 1) {
    throw new Error('Backup sem versão de esquema reconhecida.')
  }
  if (b.schemaVersion > BACKUP_SCHEMA_VERSION) {
    throw new Error(
      `Este backup foi gerado por uma versão mais nova do site (v${b.schemaVersion}). Atualize o site antes de importar.`
    )
  }
  if (!Array.isArray(b.users) || !Array.isArray(b.tasks)) {
    throw new Error('Backup incompleto: faltam listas de usuários ou tarefas.')
  }
  if (!b.settings || typeof b.settings !== 'object') {
    throw new Error('Backup incompleto: seção "settings" ausente.')
  }
  if (!b.gamification || typeof b.gamification !== 'object') {
    throw new Error('Backup incompleto: seção "gamification" ausente.')
  }
  if (typeof b.exportedAt !== 'string' || Number.isNaN(Date.parse(b.exportedAt))) {
    throw new Error('Backup sem data de exportação válida.')
  }
  return b as MktFlowBackup
}

/**
 * Restaura o backup — SUBSTITUI os dados atuais pelos do arquivo
 * (documentos ausentes no arquivo são apagados do Firestore).
 */
export async function importBackup(backup: MktFlowBackup): Promise<ImportResult> {
  const f = await db()

  let settingsDocs = 0
  for (const [name, data] of Object.entries(backup.settings)) {
    await writeDoc(f, `settings/${name}`, data ?? null)
    settingsDocs++
  }

  await writeColReplace(f, 'users', backup.users)
  await writeColReplace(f, 'tasks', backup.tasks)

  await writeDoc(f, 'gamification_settings/global', backup.gamification.global ?? null)
  await writeColReplace(
    f,
    'gamification_settings/global/icons',
    backup.gamification.icons
  )

  // Usuários de gamificação: substitui os do arquivo e apaga os que não estão.
  const keep = new Set(backup.gamification.users.map((u) => u.id))
  const existing = await getDocs(collection(f, 'gamification_users'))
  await Promise.all(
    existing.docs
      .filter((d) => !keep.has(d.id))
      .map(async (d) => {
        await deleteCol(f, `gamification_users/${d.id}/events`)
        await deleteCol(f, `gamification_users/${d.id}/achievements`)
        await deleteDoc(d.ref)
      })
  )

  let events = 0
  let achievements = 0
  for (const u of backup.gamification.users) {
    await setDoc(
      doc(f, `gamification_users/${u.id}`),
      reviveValue(u.data) as Record<string, unknown>
    )
    await writeColReplace(f, `gamification_users/${u.id}/events`, u.events)
    await writeColReplace(f, `gamification_users/${u.id}/achievements`, u.achievements)
    events += u.events.length
    achievements += u.achievements.length
  }

  return {
    users: backup.users.length,
    tasks: backup.tasks.length,
    gamificationUsers: backup.gamification.users.length,
    events,
    achievements,
    icons: backup.gamification.icons.length,
    settingsDocs,
  }
}
