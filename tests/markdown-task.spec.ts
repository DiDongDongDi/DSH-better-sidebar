/**
 * Source spans for GFM task checkboxes. The preview maps a rendered checkbox
 * to one of these by index, so the order and the offsets are the contract:
 * frontmatter and fenced examples are not checkboxes, nested items follow
 * their parent, and the flipped character is the only byte that moves.
 */
import { describe, expect, it } from 'vitest'
import { markdownTaskMarkers, toggleMarkdownTask } from '../src/client/markdown-task.ts'

const SOURCE = [
  '---',
  '- [ ] meta',
  '---',
  '',
  '- [ ] alpha',
  '- [x] beta',
  '',
  '```',
  '- [ ] in code',
  '```',
  '',
  '> - [X] quoted',
  '',
  '- [ ] parent',
  '  - [ ] child',
  '',
  '1. [ ] ordered',
  '',
].join('\n')

describe('markdown task markers', () => {
  it('lists only the tasks the preview draws, in document order', () => {
    const markers = markdownTaskMarkers(SOURCE)
    expect(markers.map(marker => marker.checked)).toEqual([
      false, // alpha
      true, // beta
      true, // quoted [X]
      false, // parent
      false, // child
      false, // ordered
    ])
    expect(markers.map(marker => SOURCE.slice(marker.from, marker.to))).toEqual([
      ' ', 'x', 'X', ' ', ' ', ' ',
    ])
  })

  it('flips only the chosen brackets', () => {
    const next = toggleMarkdownTask(SOURCE, 4)
    expect(next).not.toBeNull()
    expect(next).toContain('- [ ] parent')
    expect(next).toContain('  - [x] child')
    expect(next).toContain('- [ ] meta')
    expect(next).toContain('- [ ] in code')
    expect(next).toContain('- [x] beta')
    // Checking writes a lowercase x; unchecking an [X] writes a space.
    expect(toggleMarkdownTask(SOURCE, 2)).toContain('> - [ ] quoted')
    expect(toggleMarkdownTask(SOURCE, 1)).toContain('- [ ] beta')
  })

  it('returns null for an index the preview does not have', () => {
    expect(toggleMarkdownTask(SOURCE, 6)).toBeNull()
    expect(toggleMarkdownTask('- not a task\n', 0)).toBeNull()
  })

  it('keeps the same tasks in a CRLF document and flips the right character', () => {
    const crlf = SOURCE.replace(/\n/g, '\r\n')
    const markers = markdownTaskMarkers(crlf)
    expect(markers.map(marker => crlf.slice(marker.from, marker.to))).toEqual([
      ' ', 'x', 'X', ' ', ' ', ' ',
    ])
    const next = toggleMarkdownTask(crlf, 0)
    expect(next?.split('\r\n')[4]).toBe('- [x] alpha')
    expect(next).toContain('\r\n')
  })
})
