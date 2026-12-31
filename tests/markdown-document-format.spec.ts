import { describe, expect, it } from 'vitest'
import { formatMarkdownDocument, mapOffsetAfterFormat } from '../src/client/markdown-document-format.ts'

describe('formatMarkdownDocument', () => {
  it('normalizes headings, surrounding blank lines, and keeps Obsidian #tags intact', () => {
    const input = [
      '',
      '##   4. 范围   ',
      '整个故障处理领域，从告警的产生到改进措施的跟进',
      '#obsidian-tag 保持原样',
      '###  5.1. cfthotline 的作用',
      '正文内容',
      '',
      '',
    ].join('\n')

    const expected = [
      '## 4. 范围',
      '',
      '整个故障处理领域，从告警的产生到改进措施的跟进',
      '#obsidian-tag 保持原样',
      '',
      '### 5.1. cfthotline 的作用',
      '',
      '正文内容',
      '',
    ].join('\n')

    const out = formatMarkdownDocument(input)
    expect(out).toBe(expected)
    expect(formatMarkdownDocument(out)).toBe(expected)
  })

  it('normalizes lists, task checkboxes, and blockquotes', () => {
    const input = [
      '>全年牵引指标：3分钟未恢复告警   ',
      '>   ',
      '>1.   多告警合并定位',
      '',
      '-   无序项 A  ',
      '- [X]   已完成任务',
      '1.   推送告警卡片   ',
    ].join('\n')

    const expected = [
      '> 全年牵引指标：3分钟未恢复告警  ',
      '>',
      '> 1. 多告警合并定位',
      '',
      '- 无序项 A  ',
      '- [x] 已完成任务',
      '1. 推送告警卡片  ',
      '',
    ].join('\n')

    const out = formatMarkdownDocument(input)
    expect(out).toBe(expected)
    expect(formatMarkdownDocument(out)).toBe(expected)
  })

  it('preserves fenced code blocks, math blocks, and YAML frontmatter verbatim', () => {
    const input = [
      '---',
      'title:   keep  me   ',
      'tags: [a, b]',
      '---',
      '#  标题',
      '```ts',
      '  const x =   1   ',
      '# not a heading',
      '```',
      '$$',
      '  a +   b = c  ',
      '$$',
      '结尾段落',
    ].join('\n')

    const expected = [
      '---',
      'title:   keep  me   ',
      'tags: [a, b]',
      '---',
      '',
      '# 标题',
      '',
      '```ts',
      '  const x =   1   ',
      '# not a heading',
      '```',
      '',
      '$$',
      '  a +   b = c  ',
      '$$',
      '',
      '结尾段落',
      '',
    ].join('\n')

    const out = formatMarkdownDocument(input)
    expect(out).toBe(expected)
    expect(formatMarkdownDocument(out)).toBe(expected)
  })

  it('formats GFM tables while preserving inline code pipes and escaped pipes', () => {
    const input = [
      '前言',
      '名称|说明|对齐',
      '---|:---:|---:',
      '`a|b`|含 \\| 转义|1',
      '后文',
    ].join('\n')

    const expected = [
      '前言',
      '',
      '| 名称 | 说明 | 对齐 |',
      '| --- | :---: | ---: |',
      '| `a|b` | 含 \\| 转义 | 1 |',
      '',
      '后文',
      '',
    ].join('\n')

    const out = formatMarkdownDocument(input)
    expect(out).toBe(expected)
    expect(formatMarkdownDocument(out)).toBe(expected)
  })

  it('strips single trailing whitespace, collapses blank lines, and preserves CRLF', () => {
    const input = '第一行 \r\n\r\n\r\n第二行\t\r\n'
    expect(formatMarkdownDocument(input)).toBe('第一行\r\n\r\n第二行\r\n')
    expect(formatMarkdownDocument('   \n  ')).toBe('')
  })

  it('normalizes nested list indentation (2-space, 3-space, tabs) to 4 spaces per level idempotently', () => {
    const input = [
      '- 一级无序',
      '  - 二级无序',
      '    - [X] 三级任务',
      '  - 二级无序 B',
      '',
      '1. 一级有序',
      '   1. 二级有序',
      '\t\t- 三级 Tab 缩进',
      '   2. 二级有序 B',
      '2. 一级有序 B',
    ].join('\n')

    const expected = [
      '- 一级无序',
      '    - 二级无序',
      '        - [x] 三级任务',
      '    - 二级无序 B',
      '',
      '1. 一级有序',
      '    1. 二级有序',
      '        - 三级 Tab 缩进',
      '    2. 二级有序 B',
      '2. 一级有序 B',
      '',
    ].join('\n')

    const out = formatMarkdownDocument(input)
    expect(out).toBe(expected)
    expect(formatMarkdownDocument(out)).toBe(expected)
  })

  it('renumbers ordered lists per nesting level starting from 1', () => {
    const input = [
      '1. 机房/set 级别故障：',
      '    2. 一眼看出是否存在漏切切错的情况',
      '        1. http://localhost:5174/alarm/set-switch?tab=current',
      '        2. 一个机房+切换资源的当前切换状态的表格',
      '    3. 支持一键全局切走一个机房，无论当前是何种状态',
      '        4. 切对的不操作',
      '        5. 切错的回切后再切换',
      '        6. 未切的发起切换',
      '2. 单机/母机故障：',
      '    5. 自动检查故障的单机/母机的流量是否有剔除',
      '    6. 支持一键剔除',
    ].join('\n')

    const expected = [
      '1. 机房/set 级别故障：',
      '    1. 一眼看出是否存在漏切切错的情况',
      '        1. http://localhost:5174/alarm/set-switch?tab=current',
      '        2. 一个机房+切换资源的当前切换状态的表格',
      '    2. 支持一键全局切走一个机房，无论当前是何种状态',
      '        1. 切对的不操作',
      '        2. 切错的回切后再切换',
      '        3. 未切的发起切换',
      '2. 单机/母机故障：',
      '    1. 自动检查故障的单机/母机的流量是否有剔除',
      '    2. 支持一键剔除',
      '',
    ].join('\n')

    const out = formatMarkdownDocument(input)
    expect(out).toBe(expected)
    expect(formatMarkdownDocument(out)).toBe(expected)
  })

  it('maps cursor offset across formatting changes safely', () => {
    const oldText = '##   标题\n正文内容'
    const newText = '## 标题\n\n正文内容\n'
    const offset = mapOffsetAfterFormat(oldText, newText, oldText.length)
    expect(offset).toBeGreaterThanOrEqual(0)
    expect(offset).toBeLessThanOrEqual(newText.length)
  })
})
