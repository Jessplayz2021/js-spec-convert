// public/convert/html-text.js: the DOM-free HTML reader, HTML -> plain text and HTML -> Markdown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHtml, htmlToText, htmlToMarkdown, decodeEntities, escapeHtml, alignTable, htmlPage } from '../public/convert/html-text.js';
import { markdownToHtml } from '../public/convert/markdown.js';

const txt = (h, o) => htmlToText(h, o);
const md = (h) => htmlToMarkdown(h);

test('entities: named, numeric, the Windows-1252 range, old names without semicolons', () => {
  assert.equal(decodeEntities('&amp; &lt;&gt; &quot;&apos; &copy; &eacute; &euro; &hellip; &mdash; &nbsp;'), '& <> "\' © é € … — \u00a0');
  assert.equal(decodeEntities('&#65;&#x42;&#X43; &#128; &#x92; &#0; &#xD800; &#x110000; &#99999999999;'), 'ABC € ’ \ufffd \ufffd \ufffd \ufffd');
  assert.equal(decodeEntities('&amp &copy2026 &notit &unknown; & alone'), '& ©2026 ¬it &unknown; & alone');
  assert.equal(decodeEntities('?a=1&copy=2', true), '?a=1&copy=2');
  assert.equal(decodeEntities('&Alpha;&omega;&sigmaf;&thetasym;'), 'Αωςϑ');
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
});

test('the tree: implied end tags, attributes, raw text, depth cap', () => {
  const root = parseHtml('<p class=a id="b" data-x=\'c\' hidden>one<p>two<ul><li>x<li>y</ul>');
  const [p1, p2, ul] = root.children;
  assert.equal(p1.name, 'p');
  assert.deepEqual({ ...p1.attrs }, { class: 'a', id: 'b', 'data-x': 'c', hidden: '' });
  assert.deepEqual(p1.children, [{ text: 'one' }]);
  assert.deepEqual(p2.children, [{ text: 'two' }]);
  assert.equal(ul.children.length, 2);
  const s = parseHtml('<script>if (a < b && "</div>") {}</script><p>after');
  assert.equal(s.children[0].children[0].text, 'if (a < b && "</div>") {}');
  assert.equal(s.children[1].name, 'p');
  const t = parseHtml('<table><tr><td>1<td>2<tr><td>3</table>');
  const rows = t.children[0].children;
  assert.deepEqual(rows.map((r) => r.children.length), [2, 1]);
  // Very deep nesting is flattened, not a stack overflow.
  const deep = parseHtml(`${'<div>'.repeat(20000)}x`);
  let d = 0;
  for (let n = deep; n.children?.length; n = n.children[0]) d++;
  assert.ok(d <= 130, `depth ${d}`);
});

test('HTML to text: hidden things dropped, whitespace collapsed, blocks on their own lines', () => {
  const page = `<!DOCTYPE html><html><head><title>Page</title><style>p { color: red }</style>
    <script>document.write("no")</script><meta charset="utf-8"></head><body>
    <!-- a comment -->
    <noscript>Turn on JavaScript</noscript><template><p>hidden</p></template>
    <h1>Main   title</h1>
    <p>Hello,
       <b>world</b>&nbsp;&amp; <i>friends</i>.<br>New line.</p>
    <div>One</div><div>Two</div>
    <svg><text>vector</text></svg><select><option>choice</select><textarea>typed</textarea>
    <p>Pic: <img src="a.png" alt="a cat"> <button>Click</button></p>
  </body></html>`;
  assert.equal(txt(page), 'Main title\n==========\n\nHello, world & friends.\nNew line.\n\nOne\nTwo\n\nPic: a cat Click\n');
});

test('HTML to text: lists, tables, quotes, pre and links', () => {
  assert.equal(txt('<ul><li>a<li>b<ul><li>c</ul></ul><ol start="9"><li>x<li>y</ol>'), '- a\n- b\n  - c\n\n9. x\n10. y\n');
  assert.equal(txt('<table><tr><th>Name<th>Qty<tr><td>Apples<td>3<tr><td>Kiwi<td>12</table>'), 'Name    Qty\n------  ---\nApples  3\nKiwi    12\n');
  assert.equal(txt('<blockquote><p>Quote</p><p>More</p></blockquote>'), '> Quote\n>\n> More\n');
  assert.equal(txt('<pre>  keep\n    this   spacing\n</pre>'), '  keep\n    this   spacing\n');
  assert.equal(txt('<p><a href="https://x.example">site</a> <a href="mailto:a@b.c">mail</a> <a href="#top">top</a> <a href="javascript:x()">js</a></p>', { links: true }), 'site (https://x.example) mail (a@b.c) top js\n');
  assert.equal(txt('<p><a href="https://x.example">site</a></p>'), 'site\n');
  assert.equal(txt('<p><a href="https://x.example">https://x.example</a></p>', { links: true }), 'https://x.example\n');
  assert.equal(txt('<h2>Sub</h2><h3>Small</h3><hr><dl><dt>Term<dd>Meaning</dl>'), 'Sub\n---\n\nSmall\n\n----------\n\nTerm\n  Meaning\n');
  assert.equal(txt('<ul><li><input type="checkbox" checked> done<li><input type=checkbox> todo</ul>'), '- [x] done\n- [ ] todo\n');
  assert.equal(txt(''), '');
  assert.equal(txt('<p> </p><div></div>'), '');
});

test('HTML to Markdown: the common elements', () => {
  assert.equal(md('<h1>Title</h1><h3>Small #</h3>'), '# Title\n\n### Small \\#\n');
  assert.equal(md('<p>A <strong>bold</strong>, <em>em</em>, <del>gone</del> and <code>a`b</code>.</p>'), 'A **bold**, *em*, ~~gone~~ and ``a`b``.\n');
  assert.equal(md('<p><b> spaced </b>x</p>'), '**spaced** x\n');
  assert.equal(md('<p><a href="https://x.example/a b" title="T &quot;q&quot;">link</a> <a href="https://x.example">https://x.example</a></p>'), '[link](https://x.example/a%20b "T \\"q\\"") <https://x.example>\n');
  assert.equal(md('<p><a href="javascript:alert(1)">bad</a> <a>none</a> <img src="data:image/png;base64,AAA" alt="inline"></p>'), 'bad none inline\n');
  assert.equal(md('<p><img src="cat.png" alt="A [cat]" title="t"></p>'), '![A \\[cat\\]](cat.png "t")\n');
  assert.equal(md('<p>line one<br>line two</p>'), 'line one\\\nline two\n');
  assert.equal(md('<ul><li>a</li><li>b<ul><li>c</li></ul></li></ul><ol start="3"><li>x</li></ol>'), '- a\n- b\n  - c\n\n3. x\n');
  assert.equal(md('<ul><li><p>loose</p><p>item</p></li><li>two</li></ul>'), '- loose\n\n  item\n\n- two\n');
  assert.equal(md('<ul><li><input type="checkbox" checked disabled> done</li><li><input type="checkbox"> todo</li></ul>'), '- [x] done\n- [ ] todo\n');
  assert.equal(md('<blockquote><p>q1</p><p>q2</p></blockquote>'), '> q1\n>\n> q2\n');
  assert.equal(md('<pre><code class="language-js">if (a &lt; b) {\n  run();\n}\n</code></pre>'), '```js\nif (a < b) {\n  run();\n}\n```\n');
  assert.equal(md('<pre>has ``` inside</pre>'), '````\nhas ``` inside\n````\n');
  assert.equal(md('<p>a</p><hr><p>b</p>'), 'a\n\n---\n\nb\n');
  assert.equal(md('<div>one</div><div>two</div>'), 'one\n\ntwo\n');
});

test('HTML to Markdown: text that looks like Markdown is escaped', () => {
  assert.equal(md('<p>*stars* _under_ snake_case [x] `tick` &lt;tag&gt; ~tilde~ \\</p>'), '\\*stars\\* \\_under\\_ snake_case \\[x\\] \\`tick\\` \\<tag\\> \\~tilde\\~ \\\\\n');
  assert.equal(md('<p># not a heading</p><p>1. not a list</p><p>- nor this</p><p>+ or this</p><p>&gt; nor a quote</p>'), '\\# not a heading\n\n1\\. not a list\n\n\\- nor this\n\n\\+ or this\n\n\\> nor a quote\n');
  assert.equal(md('<p>&amp;copy; stays</p>'), '\\&copy; stays\n');
  // Whatever the HTML said, its Markdown renders back to the same words, with nothing unsafe.
  const tricky = '<p>*a* _b_ [c](d) &lt;script&gt;alert(1)&lt;/script&gt; ![e](f) `g` &amp;lt; # h</p>';
  const back = markdownToHtml(md(tricky)).html;
  assert.equal(back, '<p>*a* _b_ [c](d) &lt;script&gt;alert(1)&lt;/script&gt; ![e](f) `g` &amp;lt; # h</p>\n');
});

test('HTML to Markdown: tables', () => {
  assert.equal(
    md('<table><thead><tr><th align="left">Name</th><th style="text-align: right">Qty</th></tr></thead><tbody><tr><td>A|B</td><td><b>3</b></td></tr><tr><td colspan="2">wide</td></tr></tbody></table>'),
    '| Name | Qty |\n| :--- | ---: |\n| A\\|B | **3** |\n| wide |  |\n',
  );
  assert.equal(md('<table><caption>Prices</caption><tr><td>a</td><td>b</td></tr></table>'), 'Prices\n\n| a | b |\n| --- | --- |\n');
  // A table with lists inside isn't a simple table: its content comes out as blocks instead.
  assert.equal(md('<table><tr><td><ul><li>x</li></ul></td><td>y</td></tr></table>'), '- x\n\ny\n');
});

test('HTML to Markdown and back keeps the structure', () => {
  const source = '# Notes\n\nSome **bold**, *em* and `code` with a [link](https://x.example "T").\n\n- one\n- two\n  - nested\n\n1. first\n2. second\n\n> quoted\n\n```py\nprint("hi")\n```\n\n| A | B |\n| :--- | ---: |\n| 1 | 2 |\n';
  const htmlOut = markdownToHtml(source).html;
  assert.equal(md(htmlOut), source);
});

test('broken and hostile HTML still converts, quickly', () => {
  const cases = {
    unclosed: '<div><p>a<b>b<i>c',
    strayEnds: '</p></div></b>text</ul>',
    lonelyLt: 'a < b and c <3 d',
    badComment: '<!-- never closed <p>x',
    badTag: '<p <p>x</p>',
    quotes: '<a href="x>y">z</a>',
    deepDivs: `${'<div>'.repeat(20000)}x`,
    deepSpans: `${'<span>'.repeat(20000)}x`,
    deepB: `${'<b>'.repeat(20000)}x`,
    deepLists: `${'<ul><li>'.repeat(5000)}x`,
    deepTables: `${'<table><tr><td>'.repeat(3000)}x`,
    manyAttrs: `<a ${'x=1 '.repeat(50000)}>`,
    manyLt: '<'.repeat(100000),
    unclosedScript: `<script>${'a'.repeat(100000)}`,
    big: '<p>Hello <b>world</b> <a href="http://x">l</a></p>\n'.repeat(30000),
  };
  for (const [name, h] of Object.entries(cases)) {
    const t = Date.now();
    assert.equal(typeof txt(h), 'string', name);
    assert.equal(typeof md(h), 'string', name);
    assert.ok(Date.now() - t < 5000, `${name} took ${Date.now() - t} ms`);
  }
  assert.equal(txt('a < b and c <3 d'), 'a < b and c <3 d\n');
  assert.equal(txt('<a href="x>y">z</a>'), 'z\n');
  assert.equal(txt('<!-- never closed <p>x'), '');
});

test('alignTable and htmlPage', () => {
  assert.equal(alignTable([['a', 'bb'], ['ccc', 'd']], { header: true, aligns: ['', 'right'] }), 'a    bb\n---  --\nccc   d');
  assert.equal(alignTable([]), '');
  const page = htmlPage('A <title> & "more"', '<p>x</p>');
  assert.match(page, /^<!DOCTYPE html>\n<html lang="en">/);
  assert.match(page, /<title>A &lt;title&gt; &amp; &quot;more&quot;<\/title>/);
  assert.match(page, /Content-Security-Policy" content="default-src 'none'/);
  assert.match(page, /<main>\n<p>x<\/p>\n<\/main>/);
});

// ---------------------------------------------------------------------------------------------
// Review fixes (regressions)

/** Runs fn and fails if it takes more than `ms` milliseconds. */
function quick(label, fn, ms = 2000) {
  const t = performance.now();
  const r = fn();
  const took = performance.now() - t;
  assert.ok(took < ms, `${label} took ${Math.round(took)} ms`);
  return r;
}

test('big documents: no call-stack overflow from spreading huge arrays', () => {
  const paras = `<div>${'<p>x</p>'.repeat(200000)}</div>`;
  assert.equal(quick('paragraphs to text', () => txt(paras), 8000).split('\n\n').length, 200000);
  assert.equal(quick('paragraphs to md', () => md(paras), 8000).split('\n\n').length, 200000);
  const table = `<table>${'<tr><td>x</td><td>y</td></tr>'.repeat(200000)}</table>`;
  assert.equal(quick('table to text', () => txt(table), 8000).split('\n').length, 200001);
  assert.equal(quick('table to md', () => md(table), 8000).split('\n').length, 200002);
  assert.equal(alignTable(Array.from({ length: 200000 }, () => ['a', 'b'])).length, 200000 * 5 - 1);
  const ticks = `<pre>${'` '.repeat(200000)}</pre>`;
  assert.match(quick('pre with many backtick runs', () => md(ticks)), /^```\n` ` /);
  assert.match(md(`<pre>${'````'} a</pre>`), /^`````\n/);
  const code = `<p><code>${'` '.repeat(200000)}</code></p>`;
  assert.match(quick('code with many backtick runs', () => md(code)), /^``/);
});

test('long whitespace runs stay linear (no regex backtracking)', () => {
  const nb = String.fromCharCode(0xa0);
  for (const ws of [' '.repeat(80000), '\t'.repeat(80000), nb.repeat(80000), '\n'.repeat(80000)]) {
    quick('pre to text', () => txt(`<pre>a${ws}b</pre>`));
    quick('pre to md', () => md(`<pre>a${ws}b</pre>`));
    quick('pre ending in it', () => txt(`<pre>a${ws}</pre>`));
    quick('heading to md', () => md(`<h1>a${ws}b</h1>`));
    quick('bold to md', () => md(`<p><b>a${ws}b</b></p>`));
    quick('link to md', () => md(`<p><a href="x">a${ws}b</a></p>`));
    quick('cell to md', () => md(`<table><tr><td>a${ws}b</td></tr></table>`));
  }
  quick('many line breaks', () => md(`<p>a${'<br>'.repeat(80000)}b</p>`));
  quick('many line breaks at the end', () => md(`<p>a${'<br>'.repeat(80000)}</p>`));
  // Behaviour is unchanged by the rewrite.
  assert.equal(md('<p><b>  spaced  </b></p>'), '**spaced**\n');
  assert.equal(md('<h2>a<br>b</h2>'), '## a b\n');
  assert.equal(txt('<pre>\n\nx\n\n\n</pre>'), '\nx\n');
});

test('the page wrapper loads no pictures from the web unless asked', () => {
  assert.match(htmlPage('t', ''), /img-src 'self' data:;/);
  assert.doesNotMatch(htmlPage('t', ''), /img-src[^;]*(\*|https:)/);
  assert.match(htmlPage('t', '', { remoteImages: true }), /img-src 'self' data: https: http:;/);
  assert.match(htmlPage('t', ''), /<meta name="referrer" content="no-referrer">/);
});
