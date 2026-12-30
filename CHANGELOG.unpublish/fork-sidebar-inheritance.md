## zh
- ✨ **Fork 的会话继承父会话的侧边栏**：用「在新对话中分支」、会话行菜单或快捷键 fork 出的会话，打开时直接带着父会话的右侧栏布局（已打开的标签页、分栏、展开状态）和底部工作台状态，不再从空白指南页开始；在子会话里开关标签页只影响自己。继承在本机浏览器内完成（普通 fork 的会话头不记录父会话），其他设备 fork 出的会话仍是全新侧边栏。
  - 🧪 测试：`tests/native/fork-inherit.spec.ts`。

## en
- ✨ **Forked sessions inherit the parent's sidebar**: a session forked via "Branch in new conversation", the session row menu, or the shortcut now opens with its parent's right-column layout (open tabs, splits, expanded state) and bottom-workbench state instead of a blank guide page; opening or closing tabs in the child never affects the parent. Inheritance happens in this browser (ordinary forks record no parent on the session header), so forks made on other devices still start with a fresh sidebar.
  - 🧪 Tests: `tests/native/fork-inherit.spec.ts`.
