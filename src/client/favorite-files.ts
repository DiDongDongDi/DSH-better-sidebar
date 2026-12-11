/**
 * Favorite files store — persisted in localStorage so bookmarked files survive
 * reloads and stay in sync across the tab context menu, file tree menu, and
 * the files panel's favorites view.
 */
import { useSyncExternalStore } from 'react'

const STORAGE_KEY = 'dsh-sidebar:favorite-files:v1'

type Listener = () => void

const listeners = new Set<Listener>()
let cachedRaw: string | null | undefined
let cachedList: readonly string[] = []
let storageListenerAttached = false

function normalizePath(path: string): string {
  return path.trim()
}

function readStorage(): readonly string[] {
  if (typeof localStorage === 'undefined') return cachedList
  let raw: string | null = null
  try {
    raw = localStorage.getItem(STORAGE_KEY)
  } catch {
    return cachedList
  }
  if (raw === cachedRaw) return cachedList
  cachedRaw = raw
  if (raw === null || raw === '') {
    cachedList = []
    return cachedList
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      cachedList = []
      return cachedList
    }
    const seen = new Set<string>()
    const next: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const normalized = normalizePath(item)
      if (normalized === '' || seen.has(normalized)) continue
      seen.add(normalized)
      next.push(normalized)
    }
    cachedList = next
  } catch {
    cachedList = []
  }
  return cachedList
}

function writeStorage(next: readonly string[]): void {
  const serialized = JSON.stringify(next)
  cachedRaw = serialized
  cachedList = next
  if (typeof localStorage !== 'undefined') {
    try {
      if (next.length === 0) localStorage.removeItem(STORAGE_KEY)
      else localStorage.setItem(STORAGE_KEY, serialized)
    } catch {
      // Best-effort persistence when storage quota is unavailable.
    }
  }
  for (const listener of listeners) listener()
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === 'undefined') return
  storageListenerAttached = true
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY) return
    cachedRaw = undefined
    readStorage()
    for (const listener of listeners) listener()
  })
}

export function getFavoriteFiles(): readonly string[] {
  return readStorage()
}

export function isFavoriteFile(path: string): boolean {
  const normalized = normalizePath(path)
  if (normalized === '') return false
  return readStorage().includes(normalized)
}

export function toggleFavoriteFile(path: string): boolean {
  const normalized = normalizePath(path)
  if (normalized === '') return false
  const current = readStorage()
  if (current.includes(normalized)) {
    writeStorage(current.filter(item => item !== normalized))
    return false
  }
  writeStorage([normalized, ...current])
  return true
}

export function removeFavoriteFile(path: string): void {
  const normalized = normalizePath(path)
  if (normalized === '') return
  const current = readStorage()
  if (!current.includes(normalized)) return
  writeStorage(current.filter(item => item !== normalized))
}

export function renameFavoriteFile(oldPath: string, newPath: string): void {
  const from = normalizePath(oldPath)
  const to = normalizePath(newPath)
  if (from === '' || to === '' || from === to) return
  const current = readStorage()
  if (!current.includes(from)) return
  const seen = new Set<string>()
  const next: string[] = []
  for (const item of current) {
    const mapped = item === from ? to : item
    if (seen.has(mapped)) continue
    seen.add(mapped)
    next.push(mapped)
  }
  writeStorage(next)
}

export function subscribeFavoriteFiles(listener: Listener): () => void {
  ensureStorageListener()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useFavoriteFiles(): readonly string[] {
  return useSyncExternalStore(subscribeFavoriteFiles, getFavoriteFiles, getFavoriteFiles)
}
