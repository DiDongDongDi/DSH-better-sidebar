/**
 * Right-sidebar tab menu: mention the open file in the session composer.
 *
 * The host owns the tab strip (`关闭` / `关闭其他标签页` / `关闭右侧标签页`).
 * This row is the `sidebar.right.tab.menu.item` extension: a file tab — the
 * plugin's editor or the host's own preview — inserts the same `@` chip the
 * explorer's reference button does. A tab with no file address renders
 * nothing, so terminal / git / side-chat menus stay the host's own list.
 */
import type { ReactNode } from 'react'
import { MenuItemButton } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { Context } from '../../shared/context-types.ts'
import { addressBaseOf, resolveAddressPath } from '../shell/address-base.ts'
import { appendToDraft, directoryMention, insertDraftReference as insertFileReference } from '../sidechat/conversation-draft.ts'
import { isFavoriteFile, toggleFavoriteFile } from '../favorite-files.ts'
import { t } from '../locales/index.ts'
import { isAbsolutePath } from '../explorer/paths.ts'
import { splitTrailingLineSpec } from '../explorer/path-line.ts'
import { referenceInChat } from '../sidechat/reference-in-chat.ts'
import { parseFileAddress } from '../shell/resource-address.ts'
import type { NativeTabRecords } from './tab-adapter.tsx'

/** The file a tab menu can mention, and whether the path is already absolute. */
export interface TabMentionPath {
  readonly path: string
  readonly absolute: boolean
}

/**
 * The path a tab's content address names, with a trailing `:line` spec removed.
 *
 * A session-scoped relative address is joined onto that session's stored cwd
 * (the base the address was built with). An absolute address, or a relative
 * one whose cwd is not known yet, is returned as held: the insert then uses
 * the workspace projection for an absolute path and the address spelling for
 * a relative one.
 * @param contentId - the native tab's content address.
 * @param baseOf - the stored cwd of a session, when the caller can read it.
 * @returns the mention path, or undefined when the tab is not a file.
 */
export function tabMentionPath(
  contentId: string,
  baseOf: (sessionId: string) => string | undefined,
): TabMentionPath | undefined {
  const address = parseFileAddress(contentId)
  if (address === undefined) return undefined
  const joined = address.scope === 'absolute' || isAbsolutePath(address.path)
    ? address.path
    : resolveAddressPath(baseOf(address.sessionId), address.path)
  const path = splitTrailingLineSpec(joined)?.path ?? joined
  if (path === '' || path === '.' || path === '..') return undefined
  return { path, absolute: isAbsolutePath(path) }
}

/**
 * Insert the tab's file into one session's composer.
 *
 * Absolute paths go through the explorer's workspace-root projection, so a
 * cwd that is not the workspace root still names the file the `@` grammar
 * expects. A relative path (no cwd yet) is already the address's own
 * workspace-relative spelling, and is inserted as that.
 * @param ctx - the client context.
 * @param sessionId - the conversation whose composer receives the mention.
 * @param contentId - the native tab's content address.
 * @param isDir - whether the tab is a folder window.
 */
export function referenceOpenedTab(
  ctx: Context,
  sessionId: string,
  contentId: string,
  isDir: boolean,
): void {
  if (sessionId === '') return
  const mention = tabMentionPath(contentId, id => addressBaseOf(ctx, id))
  if (mention === undefined) return
  try {
    if (mention.absolute) {
      referenceInChat(ctx, sessionId, mention.path, isDir)
      return
    }
    if (isDir) {
      const text = directoryMention(mention.path)
      if (text !== undefined) appendToDraft(ctx, sessionId, `${text} `)
      return
    }
    insertFileReference(ctx, sessionId, { label: mention.path, ref: mention.path, text: mention.path })
  } catch (error) {
    console.warn('[dsh-better-sidebar] tab reference insert failed:', error)
  }
}

/** Whether the plugin's record for this tab is a folder window. */
function directoryTab(records: NativeTabRecords, sessionId: string, tabId: string): boolean {
  const meta = records.get(sessionId, tabId)?.tab.meta
  return typeof meta === 'object' && meta !== null && (meta as { dir?: unknown }).dir === true
}

/** One host tab, as the menu seat hands it over. */
export interface TabReferenceMenuTab {
  readonly id: string
  readonly contentId: string
}

/** Props the menu seat and the registration's inject share. */
export interface TabReferenceMenuItemProps {
  readonly ctx: Context
  readonly records: NativeTabRecords
  readonly sessionId: string
  readonly tab: TabReferenceMenuTab
  readonly dismiss: () => void
}

/**
 * The tab context-menu row. Hidden unless the tab names a file.
 * @param props - the clicked tab, the session whose composer receives it, and the host's dismiss.
 * @returns the row, or null for a tab that is not a file.
 */
export function TabReferenceMenuItem(props: TabReferenceMenuItemProps): ReactNode {
  const { ctx, records, sessionId, tab, dismiss } = props
  const mention = tabMentionPath(tab.contentId, id => addressBaseOf(ctx, id))
  if (mention === undefined) return null
  const isDir = directoryTab(records, sessionId, tab.id)
  const favorited = !isDir && isFavoriteFile(mention.path)
  return (
    <>
      <MenuItemButton
        separatorBefore
        onSelect={() => {
          dismiss()
          referenceOpenedTab(ctx, sessionId, tab.contentId, isDir)
        }}
      >
        {t('referenceTabInChat')}
      </MenuItemButton>
      {!isDir && (
        <MenuItemButton
          onSelect={() => {
            dismiss()
            toggleFavoriteFile(mention.path)
          }}
        >
          {favorited ? t('unfavoriteFile') : t('favoriteFile')}
        </MenuItemButton>
      )}
    </>
  )
}
