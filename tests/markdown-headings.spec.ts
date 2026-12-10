// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { numberMarkdownHeadings, numberMarkdownHeadingsText } from '../src/client/markdown-headings.ts'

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

  it('skips a single leading H1 document title when deeper headings exist', () => {
    const input = [
      '# 故障自愈方案',
      '## 背景',
      '## 当前故障处理痛点',
      '### 告警分发',
      '### 故障定位',
    ].join('\n')

    expect(numberMarkdownHeadingsText(input)).toBe([
      '# 故障自愈方案',
      '## 1. 背景',
      '## 2. 当前故障处理痛点',
      '### 2.1. 告警分发',
      '### 2.2. 故障定位',
    ].join('\n'))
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
