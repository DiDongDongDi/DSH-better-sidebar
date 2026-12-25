/**
 * Keep the completed-task presentation tied to the checkbox state. This is a
 * CSS contract rather than a React class: the host Markdown renderer owns the
 * list-item DOM and the preview only enables its inputs.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync('src/client/editor/editor.module.css', 'utf8')

describe('markdown task preview styles', () => {
  it('strikes and dims checked task rows with theme tokens', () => {
    const rule = /\.editorMd\s+:global\(li\.task-list-item:has\([^)]*input\[type='checkbox'\]:checked[^)]*\)\)\s*\{([\s\S]*?)\}/u.exec(css)?.[1] ?? ''
    expect(rule).toContain('color: var(--dsw-alias-label-secondary)')
    expect(rule).toContain('text-decoration-line: line-through')
    expect(rule).toContain('text-decoration-color: var(--dsw-alias-label-secondary)')
  })
})
