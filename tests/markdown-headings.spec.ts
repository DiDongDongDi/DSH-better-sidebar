// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { isNumberHeadingsShortcut, markdownSurfaceOwnsHeadingShortcut, numberMarkdownHeadings, numberMarkdownHeadingsText } from '../src/client/markdown-headings.ts'

describe('markdown-headings', () => {
  it('numbers nested headings with trailing dots', () => {
    const input = [
      '## 背景',
      '## 当前故障处理痛点',
      '### 告警分发',
      '正文内容',
      '### 故障定位',
      '### 故障处理',
      '## 目标场景',
      '## 场景闭环',
    ].join('\n')

    expect(numberMarkdownHeadingsText(input)).toBe([
      '## 1. 背景',
      '## 2. 当前故障处理痛点',
      '### 2.1. 告警分发',
      '正文内容',
      '### 2.2. 故障定位',
      '### 2.3. 故障处理',
      '## 3. 目标场景',
      '## 4. 场景闭环',
    ].join('\n'))
  })

  it('numbers a single leading H1 and its nested headings hierarchically', () => {
    const input = [
      '# 变更步骤',
      '## 新增 set',
      '## 切量',
      '### 灰度切量',
      '## 删除老 set',
    ].join('\n')

    const numbered = numberMarkdownHeadingsText(input)
    expect(numbered).toBe([
      '# 1. 变更步骤',
      '## 1.1. 新增 set',
      '## 1.2. 切量',
      '### 1.2.1. 灰度切量',
      '## 1.3. 删除老 set',
    ].join('\n'))

    expect(numberMarkdownHeadingsText(numbered)).toBe(numbered)
  })

  it('numbers H1 headings when multiple H1 headings exist', () => {
    const input = [
      '# 第一章',
      '## 第一节',
      '# 第二章',
    ].join('\n')

    expect(numberMarkdownHeadingsText(input)).toBe([
      '# 1. 第一章',
      '## 1.1. 第一节',
      '# 2. 第二章',
    ].join('\n'))
  })

  it('is idempotent and renumbers existing heading prefixes', () => {
    const input = [
      '## 5. 背景',
      '### 9.9 告警分发',
      '### 2.2. 故障定位',
      '## 1. 目标场景',
    ].join('\n')

    const once = numberMarkdownHeadingsText(input)
    expect(once).toBe([
      '## 1. 背景',
      '### 1.1. 告警分发',
      '### 1.2. 故障定位',
      '## 2. 目标场景',
    ].join('\n'))

    expect(numberMarkdownHeadingsText(once)).toBe(once)
  })

  it('ignores YAML frontmatter and fenced code blocks', () => {
    const input = [
      '---',
      '# frontmatter comment',
      'title: test',
      '---',
      '## 第一节',
      '```bash',
      '# not a heading',
      '## also not a heading',
      '```',
      '~~~md',
      '## still not a heading',
      '~~~',
      '## 第二节',
    ].join('\n')

    expect(numberMarkdownHeadingsText(input)).toBe([
      '---',
      '# frontmatter comment',
      'title: test',
      '---',
      '## 1. 第一节',
      '```bash',
      '# not a heading',
      '## also not a heading',
      '```',
      '~~~md',
      '## still not a heading',
      '~~~',
      '## 2. 第二节',
    ].join('\n'))
  })

  it('handles skipped heading levels without zero segments', () => {
    const input = [
      '## 一级',
      '#### 三级',
      '### 二级',
    ].join('\n')

    expect(numberMarkdownHeadingsText(input)).toBe([
      '## 1. 一级',
      '#### 1.1.1. 三级',
      '### 1.2. 二级',
    ].join('\n'))
  })

  it('matches Cmd/Ctrl+Alt+U by physical key, including macOS Dead Option keys', () => {
    const base = { altKey: true, metaKey: true, ctrlKey: false, shiftKey: false, repeat: false }
    expect(isNumberHeadingsShortcut({ ...base, code: 'KeyU' })).toBe(true)
    expect(isNumberHeadingsShortcut({ ...base, code: 'KeyU', metaKey: false, ctrlKey: true })).toBe(true)
    expect(isNumberHeadingsShortcut({ ...base, code: 'KeyU', altKey: false })).toBe(false)
    expect(isNumberHeadingsShortcut({ ...base, code: 'KeyU', shiftKey: true })).toBe(false)
    expect(isNumberHeadingsShortcut({ ...base, code: 'KeyI' })).toBe(false)
    expect(isNumberHeadingsShortcut({ ...base, code: 'KeyU', repeat: true })).toBe(false)
  })

  it('claims the shortcut for the open markdown surface and leaves other editors alone', () => {
    const surface = document.createElement('div')
    const child = document.createElement('div')
    surface.append(child)
    document.body.append(surface)
    const outside = document.createElement('div')
    outside.hidden = true
    document.body.append(outside)

    child.addEventListener('keydown', (event) => {
      expect(markdownSurfaceOwnsHeadingShortcut(event, surface)).toBe(true)
      expect(markdownSurfaceOwnsHeadingShortcut(event, outside)).toBe(false)
    })
    child.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyU', metaKey: true, altKey: true, bubbles: true, cancelable: true }))

    surface.remove()
    outside.remove()
  })

  it('updates a CodeMirror EditorView in-place via numberMarkdownHeadings', () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: '## A\n### B\n## C',
      }),
    })

    const handled = numberMarkdownHeadings(view)
    expect(handled).toBe(true)
    expect(view.state.doc.toString()).toBe('## 1. A\n### 1.1. B\n## 2. C')
    view.destroy()
  })
})
