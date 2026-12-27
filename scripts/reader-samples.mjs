// node scripts/reader-samples.mjs — refresh the offline reader from this checkout.
// Keep snapshots out of the unpacked extension. Every run gets its own directory.
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isInside } from './qa-session.mjs';
import { shortSamples } from '../tests/fixtures/reader-samples/short.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixtures = join(root, 'tests/fixtures/reader-samples');
const read = name => readFileSync(join(fixtures, name), 'utf8').trim().replace(/\r\n/g, '\n');

export function makeReaderSamples(parent = process.env.PBP_QA_REPORT_DIR || join(homedir(), '.local/share/pbp-qa-report')) {
  if (isInside(parent, root)) throw new Error('请把阅读样本输出到仓库外的目录。');
  const english = read('english.md').split('\n\n');
  const translation = read('translation.md').split('\n\n');
  if (english.length !== translation.length || english.some((block, i) =>
    block.match(/^(?:#+|>) /)?.[0] !== translation[i].match(/^(?:#+|>) /)?.[0])) {
    throw new Error('请核对英文与译文的段落、标题和引语。');
  }
  const graph = Buffer.from(read('levels.svg')).toString('base64');
  const articles = {
    ferry: { title: '桥下还有一班船', lang: 'zh-CN', markdown: read('ferry.md') },
    book: { title: 'The Last Name in the Book', lang: 'en', markdown: english.join('\n\n'), translation },
    letters: { title: '候车室的留言簿', markdown: read('letters.md') },
    gauge: { title: '水位图上缺了一小时', lang: 'zh-CN', math: true,
      target: 'en', translation: read('gauge-en.md').split('\n\n'),
      markdown: read('gauge.md').replace('](levels.svg)', '](data:image/svg+xml;base64,' + graph + ')') },
    long: { title: 'Crossing the River', lang: 'en' },
    forum: { title: 'Which way does the six o’clock ferry go?', lang: 'en',
      markdown: read('forum.md'), translation: read('forum-zh.md').split('\n\n') },
    ...shortSamples(graph)
  };
  const messages = JSON.parse(readFileSync(join(root, '_locales/zh_CN/messages.json'), 'utf8'));
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const out = mkdtempSync(join(parent, 'read-'));
  const write = (name, source) => writeFileSync(join(out, name), source);
  const copy = path => {
    const dest = join(out, path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(root, path), dest);
  };
  // Preserve the reader's real script order and lazy loading. Copy only static
  // assets referenced by its HTML, renderers and the local dictionary loader.
  const html = readFileSync(join(root, 'md-preview.html'), 'utf8');
  for (const [, path] of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([\w./-]+\.(?:js|css))"/g)) {
    if (!isInside(join(root, path), root) || path.startsWith('/')) throw new Error('无效的本地依赖路径');
    copy(path);
  }
  for (const path of ['vendor/highlight.min.js', 'vendor/mermaid.min.js', 'dict-pack.js', 'vendor/defuddle.js', 'site-rules.js']) copy(path);
  cpSync(join(root, 'vendor/katex'), join(out, 'vendor/katex'), { recursive: true });
  for (const name of ['index.html', 'long.js', 'project.js', 'boot.js']) copyFileSync(join(fixtures, name), join(out, name));
  copyFileSync(join(root, 'tests/fixtures/chrome-mock.js'), join(out, 'chrome-mock.js'));
  // Chromium shares file: IndexedDB across snapshots. Keep each kit's
  // synthetic article URLs distinct without putting a local path in them.
  write('articles.js', 'const sampleId = ' + JSON.stringify(basename(out)) + ';\n' +
    'const articles = ' + JSON.stringify(articles) + ';\n');
  write('messages.js', 'const sampleMessages = ' + JSON.stringify(messages) + ';\n');
  // The export loaders read these as text. A file: page cannot fetch the
  // mock extension URLs, even though its own <link> styles render correctly.
  const styles = ['vendor/hljs-github.min.css', 'vendor/hljs-github-dark.min.css', 'vendor/katex/katex.min.css'];
  const css = styles.map(path => [path, readFileSync(join(out, path), 'utf8')]);
  write('styles.js', 'const sampleStyles = ' + JSON.stringify(css) + ';\n');
  // No extension profile, API keys, remote fonts, network requests or external frames.
  const setup = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src file:; style-src file: 'unsafe-inline'; font-src file: data:; img-src data: blob:; form-action 'none'; base-uri 'none'">
  <script src="chrome-mock.js"></script><script src="messages.js"></script>
  <script src="articles.js"></script><script src="styles.js"></script>
  <script src="site-rules.js"></script><script src="vendor/defuddle.js"></script><script src="project.js"></script>
  <script src="long.js"></script><script src="boot.js"></script>`;
  write('md-preview.html', html.replace(/<head>/i, '<head>\n  ' + setup));
  return join(out, 'index.html');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(makeReaderSamples());
}
