// Shared inputs for the picker and browser regressions. Keep deliberate
// blank lines, list indentation and repeated references in the Markdown.
export const nestedCode = '1. Run the example.\n\n   ```js\n   const result = read(33);\n   ```';
export const nestedFlow = '> Check the diagram.\n>\n> ```mermaid\n> flowchart LR\n> A[Check] --> B[Save]\n> ```';

export function shortSamples(graph) {
  const image = '![water](data:image/svg+xml;base64,' + graph + ')';
  return {
    links: {
      title: '脚注互引', lang: 'en',
      check: '从正文进入第一条脚注，再沿编号往返。按 Esc 回到正文的引用处。',
      markdown: 'River[^a].\n\n[^a]: First [^b].\n[^b]: Second [^a].'
    },
    list: {
      title: '窄窗任务列表', lang: 'en',
      check: '把窗口调窄，检查任务框旁的圆点、嵌套层级和有序列表的编号。',
      markdown: [
        '## Readings',
        '- [x] Done\n- [ ] Pending\n- Group\n  - [x] Nested\n  - Plain',
        'Loose list:', '- [ ] Verify\n\n- [x] Sign off',
        '1. [x] First step\n2. Next step', 'Continue reading. '.repeat(120)
      ].join('\n\n')
    },
    nestedPlot: {
      title: '引文与列表里的图注', lang: 'en',
      check: '分别查看引用和列表里的水位图。切换为仅译文，核对图注字形和图片数量。',
      markdown: '> ' + image + '\n> *Water level.*\n\n- Station\n\n- ' + image + '\n  *Water level.*',
      translation: ['> ![water](levels.svg)\n> *水位。*', '- 水位站\n\n- ![water](levels.svg)\n  *水位。*']
    },
    nestedCode: {
      title: '列表里的代码与引文里的流程图', lang: 'en',
      check: '切换为仅译文，复制列表里的代码，再用键盘打开流程图。按 Esc 后焦点应回到图上。',
      markdown: nestedCode + '\n\n' + nestedFlow,
      translation: [nestedCode.replace('Run the example.', '运行示例。'), nestedFlow.replace('Check the diagram.', '检查流程图。')]
    },
    project: {
      title: 'Atlas 开源项目首页', lang: 'en',
      check: '调窄窗口，查看徽章和下载按钮换行后的间距。切换双语，检查署名、头像和右对齐的步数列。',
      // Images without prose do not consume translation work items.
      translation: [
        'Atlas 把渡口附近的步道地图保存在本机。离开码头前先下载一份，末班船开走后也能查到各站的步行时间。',
        '<table><tbody><tr><td><strong>12 公里</strong><br>步道全长</td><td><strong>45 分钟</strong><br>从码头<br>走到山脊</td></tr></tbody></table>',
        '[![Build](build.svg)](build) · [![License](license.svg)](license) · [![Source](source.svg)](source)  \n由渡船船员维护。',
        '上次更新由 ![Lee](lee.svg) Lee 完成。东侧步道现已改从新凉亭后方经过。',
        '| 路线 | 步数 |\n| --- | --- |\n| 码头 | 42 |\n| 山脊 | 1250 |',
        '从老码头沿蓝线走。人行桥狭窄，请等下山的人通过后再过桥。'
      ]
    }
  };
}
