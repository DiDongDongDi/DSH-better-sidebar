import type { ReactNode } from 'react'
import type { MarkdownTableAction, TableMenuCapabilities } from '../markdown-table.ts'
import clsx from 'clsx'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { t } from '../locales/index.ts'
import { MenuSurface } from '../ui/index.ts'
import css from './markdown-table-menu.module.css'

export interface MarkdownTableMenuState {
  kind: 'insert' | 'table'
  x: number
  y: number
  /** Document offset where the user right-clicked (for insert or table lookup). */
  pos: number
  /** Explicit logical cell coordinates when triggered from Live TableWidget. */
  rowIndex?: number
  colIndex?: number
  capabilities?: TableMenuCapabilities
}

interface MarkdownTableMenuProps {
  menu: MarkdownTableMenuState
  onInsertTable: (cols: number, totalRows: number, pos: number) => void
  onTableAction: (action: MarkdownTableAction) => void
  onClose: () => void
}

const GRID_MAX = 6

export function MarkdownTableMenu({
  menu,
  onInsertTable,
  onTableAction,
  onClose,
}: MarkdownTableMenuProps): ReactNode {
  const ref = useRef<HTMLDivElement>(null)
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: menu.x, top: menu.y })
  const [hoverSize, setHoverSize] = useState<{ cols: number; rows: number }>({ cols: 3, rows: 3 })

  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) {
      setCoords({ left: menu.x, top: menu.y })
      return
    }
    const rect = el.getBoundingClientRect()
    const margin = 8
    const maxX = Math.max(margin, window.innerWidth - rect.width - margin)
    const maxY = Math.max(margin, window.innerHeight - rect.height - margin)
    setCoords({
      left: Math.min(Math.max(margin, menu.x), maxX),
      top: Math.min(Math.max(margin, menu.y), maxY),
    })
  }, [menu.x, menu.y, menu.kind])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && ref.current?.contains(event.target)) return
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
    }
    const onResize = (): void => { onClose() }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
    }
  }, [onClose])

  if (menu.kind === 'insert') {
    const cells: ReactNode[] = []
    for (let r = 1; r <= GRID_MAX; r++) {
      for (let c = 1; c <= GRID_MAX; c++) {
        const active = r <= hoverSize.rows && c <= hoverSize.cols
        cells.push(
          <button
            key={`${r}-${c}`}
            type="button"
            className={clsx(css.gridCell, active && css.gridCellActive)}
            aria-label={`${c} x ${r}`}
            onMouseEnter={() => { setHoverSize({ cols: c, rows: r }) }}
            onFocus={() => { setHoverSize({ cols: c, rows: r }) }}
            onClick={() => {
              onInsertTable(c, Math.max(2, r), menu.pos)
              onClose()
            }}
          />,
        )
      }
    }

    return (
      <MenuSurface
        ref={ref}
        className={css.menu}
        style={{ left: coords.left, top: coords.top }}
        data-dsh-markdown-table-menu="insert"
        onContextMenu={(event) => { event.preventDefault() }}
      >
        <div className={css.sectionLabel}>
          <span>{t('mdTableInsert')}</span>
          <span className={css.sizeBadge}>{hoverSize.cols} × {Math.max(2, hoverSize.rows)}</span>
        </div>
        <div className={css.grid}>{cells}</div>
        <div className={css.separator} role="separator" />
        <button
          type="button"
          role="menuitem"
          className={css.item}
          onClick={() => {
            onInsertTable(3, 3, menu.pos)
            onClose()
          }}
        >
          <span>{t('mdTableInsertDefault')}</span>
          <span className={css.hint}>3 × 3</span>
        </button>
      </MenuSurface>
    )
  }

  const cap = menu.capabilities
  const run = (action: MarkdownTableAction): void => {
    onTableAction(action)
    onClose()
  }

  return (
    <MenuSurface
      ref={ref}
      className={css.menu}
      style={{ left: coords.left, top: coords.top }}
      data-dsh-markdown-table-menu="table"
      onContextMenu={(event) => { event.preventDefault() }}
    >
      <div className={css.sectionLabel}>{t('mdTableAlign')}</div>
      <div className={css.alignRow}>
        <button
          type="button"
          role="menuitem"
          className={clsx(css.alignBtn, cap?.alignment === 'left' && css.alignBtnActive)}
          onClick={() => { run('alignLeft') }}
        >
          {t('mdTableAlignLeft')}
        </button>
        <button
          type="button"
          role="menuitem"
          className={clsx(css.alignBtn, cap?.alignment === 'center' && css.alignBtnActive)}
          onClick={() => { run('alignCenter') }}
        >
          {t('mdTableAlignCenter')}
        </button>
        <button
          type="button"
          role="menuitem"
          className={clsx(css.alignBtn, cap?.alignment === 'right' && css.alignBtnActive)}
          onClick={() => { run('alignRight') }}
        >
          {t('mdTableAlignRight')}
        </button>
      </div>

      <div className={css.separator} role="separator" />
      <div className={css.sectionLabel}>{t('mdTableRowGroup')}</div>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        disabled={cap?.canInsertRowAbove === false}
        onClick={() => { run('insertRowAbove') }}
      >
        <span>{t('mdTableInsertRowAbove')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        onClick={() => { run('insertRowBelow') }}
      >
        <span>{t('mdTableInsertRowBelow')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        onClick={() => { run('duplicateRow') }}
      >
        <span>{t('mdTableDuplicateRow')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        disabled={cap?.canMoveRowUp === false}
        onClick={() => { run('moveRowUp') }}
      >
        <span>{t('mdTableMoveRowUp')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        disabled={cap?.canMoveRowDown === false}
        onClick={() => { run('moveRowDown') }}
      >
        <span>{t('mdTableMoveRowDown')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={clsx(css.item, css.itemDanger)}
        disabled={cap?.canDeleteRow === false}
        onClick={() => { run('deleteRow') }}
      >
        <span>{t('mdTableDeleteRow')}</span>
      </button>

      <div className={css.separator} role="separator" />
      <div className={css.sectionLabel}>{t('mdTableColGroup')}</div>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        onClick={() => { run('insertColLeft') }}
      >
        <span>{t('mdTableInsertColLeft')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        onClick={() => { run('insertColRight') }}
      >
        <span>{t('mdTableInsertColRight')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        onClick={() => { run('duplicateCol') }}
      >
        <span>{t('mdTableDuplicateCol')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        disabled={cap?.canMoveColLeft === false}
        onClick={() => { run('moveColLeft') }}
      >
        <span>{t('mdTableMoveColLeft')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        disabled={cap?.canMoveColRight === false}
        onClick={() => { run('moveColRight') }}
      >
        <span>{t('mdTableMoveColRight')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={clsx(css.item, css.itemDanger)}
        disabled={cap?.canDeleteCol === false}
        onClick={() => { run('deleteCol') }}
      >
        <span>{t('mdTableDeleteCol')}</span>
      </button>

      <div className={css.separator} role="separator" />
      <button
        type="button"
        role="menuitem"
        className={css.item}
        disabled={cap?.canSort === false}
        onClick={() => { run('sortAsc') }}
      >
        <span>{t('mdTableSortAsc')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        disabled={cap?.canSort === false}
        onClick={() => { run('sortDesc') }}
      >
        <span>{t('mdTableSortDesc')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={css.item}
        onClick={() => { run('formatTable') }}
      >
        <span>{t('mdTableFormat')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={clsx(css.item, css.itemDanger)}
        onClick={() => { run('deleteTable') }}
      >
        <span>{t('mdTableDelete')}</span>
      </button>
    </MenuSurface>
  )
}
