// public/convert/markdown.js: CommonMark-ish rendering, and above all that it is safe.
import test from 'node:test';
import assert from 'node:assert/strict';
import { markdownToHtml, markdownToText, parseInline } from '../public/convert/markdown.js';
import { isSafeUrl } from '../public/convert/html-text.js';

const html = (md) => markdownToHtml(md).html;
const inline = (md) => html(md).replace(/^<p>|<\/p>\n$/g, '');

// ---------------------------------------------------------------------------------------------
// An independent safety check of rendered HTML: every "<" starts an allowed tag, every attribute
// is allowed, quoted, and link/image addresses are printable ASCII with a safe scheme.

const TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'em', 'strong', 'del', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'a', 'img', 'br', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'input']);
const ATTRS = new Set(['id', 'class', 'href', 'src', 'alt', 'title', 'start', 'style', 'type', 'disabled', 'checked']);
const TAG = /<(\/?)([a-zA-Z0-9]+)((?:\s+[a-z-]+(?:="[^"<>]*")?)*)\s*>/y;
const unescapeAttr = (v) => v.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function assertSafeHtml(out, source = '') {
  const fail = (why) => assert.fail(`${why}\nsource: ${JSON.stringify(source).slice(0, 300)}\noutput: ${JSON.stringify(out).slice(0, 500)}`);
  for (let i = out.indexOf('<'); i !== -1; i = out.indexOf('<', i + 1)) {
    TAG.lastIndex = i;
    const m = TAG.exec(out);
    if (!m) fail(`stray "<" at ${i}: ${out.slice(i, i + 40)}`);
    if (!TAGS.has(m[2])) fail(`tag ${m[2]} not allowed`);
    for (const a of m[3].matchAll(/([a-z-]+)(?:="([^"]*)")?/g)) {
      if (!ATTRS.has(a[1])) fail(`attribute ${a[1]} not allowed`);
      if (a[1] === 'href' || a[1] === 'src') {
        const v = unescapeAttr(a[2]);
        if (!/^[\x21-\x7e]*$/.test(v)) fail('address has spaces or controls');
        const scheme = /^([^/?#]*?):/.exec(v);
        if (scheme && !/^(https?|mailto)$/i.test(scheme[1])) fail(`unsafe scheme ${scheme[1]}`);
      }
      if (a[1] === 'style' && !/^text-align:(left|right|center)$/.test(a[2])) fail('odd style');
    }
  }
  if (/<script|<iframe|<svg|<object|<embed|<style|<form/i.test(out)) fail('a dangerous tag got through');
  // No event-handler attribute outside quoted values.
  if (/\son\w+\s*=/i.test(out.replace(/="[^"]*"/g, '=""').replace(/>[^<]*</g, '><'))) fail('an on* attribute appeared');
}

/** A small seeded random generator, so failures can be repeated. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------
// Security

test('raw HTML is shown as text, never passed through', () => {
  const cases = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<a href="javascript:alert(1)">x</a>',
    '<div onclick="alert(1)">x</div>',
    '<iframe src="https://evil.example"></iframe>',
    '<svg onload=alert(1)>',
    '<style>body{display:none}</style>',
    '<!-- comment --><b>bold</b>',
    '# <script>alert(1)</script>',
    '- <script>x</script>',
    '> <img src=x onerror=alert(1)>',
    '| <script> | b |\n|---|---|\n| <img onerror=x> | 2 |',
    '*<script>*',
    '[<script>alert(1)</script>](http://x.y)',
    '![<script>"onerror="](http://x.y/a.png)',
    '```\n<script>alert(1)</script>\n```',
    '`<script>`',
    '<scr<script>ipt>alert(1)</script>',
  ];
  for (const md of cases) {
    const r = markdownToHtml(md);
    assertSafeHtml(r.html, md);
  }
  assert.equal(inline('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
  assert.equal(inline('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(markdownToHtml('<b>hi</b> and <i>x</i>').rawHtml, 4);
});

test('javascript:, vbscript:, data: and other schemes are dropped from links and images, however they are disguised', () => {
  const bad = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'JAVASCRIPT:alert(1)',
    '&#106;avascript:alert(1)',
    '&#x6A;avascript:alert(1)',
    '&#X6a;&#x61;vascript:alert(1)',
    '&#0000106;avascript:alert(1)',
    'javascript&colon;alert(1)',
    'java&Tab;script:alert(1)',
    'java&NewLine;script:alert(1)',
    'java&#9;script:alert(1)',
    'java&#x0A;script:alert(1)',
    'java&#x0D;script:alert(1)',
    'jav&#x00;ascript:alert(1)',
    '&#x20;javascript:alert(1)',
    '%6Aavascript:alert(1)',
    'javascript%3Aalert(1)',
    'jav\u200bascript:alert(1)',
    'java\u00adscript:alert(1)',
    '\ufeffjavascript:alert(1)',
    'vbscript:msgbox(1)',
    'VBScript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'DATA:image/svg+xml,<svg onload=alert(1)>',
    'file:///etc/passwd',
    'jav\\ascript:alert(1)',
    'javascript\\:alert(1)',
    '&amp;#106;avascript:alert(1)',
    'livescript:x',
    'blob:https://x.y/abc',
  ];
  for (const url of bad) {
    for (const md of [`[click](${url})`, `[click](<${url}>)`, `![pic](${url})`, `[click][r]\n\n[r]: ${url}`, `[click](${url} "title")`]) {
      const r = markdownToHtml(md);
      assertSafeHtml(r.html, md);
      assert.doesNotMatch(r.html, /href=|src=/, `kept an address: ${md} -> ${r.html}`);
      if (/^!?\[\w+\]\(/.test(md) && !/[\s<>\ufeff]/.test(url)) assert.ok(r.unsafe >= 1, md);
    }
  }
  // Raw control characters and spaces inside the address (allowed inside <...>).
  for (const md of ['[x](<java script:alert(1)>)', '[x](<\u0001javascript:alert(1)>)', '[x](<javascript\t:alert(1)>)', '[x]( javascript:alert(1))', '[x](\njavascript:alert(1))']) {
    const out = html(md);
    assertSafeHtml(out, md);
    assert.doesNotMatch(out, /href=/, md);
  }
  // Autolinks with a bad scheme stay as text.
  assert.doesNotMatch(html('<javascript:alert(1)>'), /href=/);
  assert.doesNotMatch(html('<vbscript:alert(1)>'), /href=/);
  assert.doesNotMatch(html('<data:text/html,x>'), /href=/);
  // The link text survives.
  assert.equal(inline('[click me](javascript:alert(1))'), 'click me');
  assert.equal(inline('![a cat](javascript:alert(1))'), 'a cat');
});

test('safe addresses are kept: http, https, mailto and relative', () => {
  const good = ['http://x.y/a', 'https://x.y/a?b=1&c=2#d', 'HTTPS://X.Y', 'mailto:me@x.y', '/root/path', 'page.html', './a/b', '../up', '#section', '?q=1', '//cdn.example/x.js', 'a/b:c', 'https://x.y/a:b'];
  for (const url of good) {
    const out = html(`[x](${url})`);
    assertSafeHtml(out);
    assert.match(out, /<a href="/, url);
  }
  assert.equal(inline('[x](https://x.y/a?b=1&c=2)'), '<a href="https://x.y/a?b=1&amp;c=2">x</a>');
  assert.equal(inline('![cat](cat.png "A cat")'), '<img src="cat.png" alt="cat" title="A cat">');
});

test('quotes and angle brackets cannot break out of attributes', () => {
  const cases = [
    '[x](https://a.example/"onmouseover="alert(1))',
    "[x](https://a.example/'onmouseover='alert(1))",
    '[x](<https://a.example/" onmouseover="alert(1)>)',
    '[x](https://a.example/ "a\\" onmouseover=\\"alert(1)")',
    "[x](https://a.example/ 'a\" onmouseover=\"alert(1)')",
    '[x](https://a.example/ (a" onmouseover="alert(1)))',
    '![a" onerror="alert(1)](https://a.example/p.png)',
    '![a" onerror="alert(1)](https://a.example/p.png "t\\"x")',
    '[x](https://a.example/><script>alert(1)</script>)',
    '[x](https://a.example/&quot;onmouseover=&quot;alert(1))',
    '[x](https://a.example/&#34;onmouseover=&#34;alert(1))',
    '<https://a.example/"onmouseover="alert(1)>',
    'https://a.example/"onmouseover="alert(1)',
    'www.a.example/"onmouseover="alert(1)',
    '```js" onclick="alert(1)\nx\n```',
    '```<script>\nx\n```',
    '[r]\n\n[r]: https://a.example/"x "t\\"onclick=\\"y"',
  ];
  for (const md of cases) {
    const out = html(md);
    assertSafeHtml(out, md);
  }
  assert.equal(inline('[x](https://a.example/"y")'), '<a href="https://a.example/%22y%22">x</a>');
  assert.equal(inline('[x](https://a.example/ "say \\"hi\\"")'), '<a href="https://a.example/" title="say &quot;hi&quot;">x</a>');
});

test('fuzz: random mixes of dangerous pieces always render safe HTML', () => {
  const pieces = ['<script>', '</script>', '<img src=x onerror=alert(1)>', 'javascript:', 'JaVaScRiPt:', '&#106;', '&#x6A;', '&colon;', '&Tab;', '&amp;', '&quot;', '"', "'", '`', '``', '```', '~~~', '[', ']', '(', ')', '![', '<', '>', '*', '**', '_', '~', '~~', '\n', '\n\n', ' ', '  \n', 'a', 'b c', 'http://x.y', 'https://', 'www.a.b', 'mailto:', '\\', '&', '#', '# ', '- ', '1. ', '> ', '|', '| --- |', '---', '\t', '    ', '\u0000', '\u200b', 'on', 'onerror=', '=', 'data:', 'vbscript:', '<a href="javascript:x">', '%0a', '[x]: ', '[ ] ', '[x] ', ':', '/', '?', '#x', '<https://x.y>', '<a@b.c>', 'é', '😀'];
  const rand = rng(20261214);
  for (let n = 0; n < 2500; n++) {
    let md = '';
    const len = 1 + Math.floor(rand() * 60);
    for (let k = 0; k < len; k++) md += pieces[Math.floor(rand() * pieces.length)];
    const r = markdownToHtml(md);
    assertSafeHtml(r.html, md);
    assert.equal(typeof markdownToText(md), 'string');
  }
});

test('isSafeUrl on its own', () => {
  for (const u of ['javascript:x', ' javascript:x', 'java\tscript:x', 'java\nscript:x', 'JAVASCRIPT:x', '&#106;avascript:x', 'data:x', 'vbscript:x', 'file:x', 'x:y', 'javascript&#58;x', 'javascript&#x3a;x', 'javascript&colon;x']) {
    assert.equal(isSafeUrl(u), false, u);
  }
  for (const u of ['', 'http://a', 'https://a', 'mailto:a@b', '/a', 'a', '#a', '?a=b:c', 'a/b:c', '//a.b', 'https://a.b/c:d']) {
    assert.equal(isSafeUrl(u), true, u);
  }
});

// ---------------------------------------------------------------------------------------------
// Rendering

test('headings: ATX with closing hashes, setext, ids that stay unique', () => {
  assert.equal(html('# One'), '<h1 id="one">One</h1>\n');
  assert.equal(html('###### Six ######'), '<h6 id="six">Six</h6>\n');
  assert.equal(html('####### Seven'), '<p>####### Seven</p>\n');
  assert.equal(html('#NoSpace'), '<p>#NoSpace</p>\n');
  assert.equal(html('# Hash # in it #'), '<h1 id="hash--in-it">Hash # in it</h1>\n');
  assert.equal(html('Title\n====='), '<h1 id="title">Title</h1>\n');
  assert.equal(html('Sub\n---'), '<h2 id="sub">Sub</h2>\n');
  assert.equal(html('# A\n# A\n# A'), '<h1 id="a">A</h1>\n<h1 id="a-1">A</h1>\n<h1 id="a-2">A</h1>\n');
  assert.equal(markdownToHtml('Intro\n\n## The *real* title\n\n# Later').title, 'The real title');
});

test('paragraphs, soft and hard line breaks', () => {
  assert.equal(html('a\nb'), '<p>a\nb</p>\n');
  assert.equal(html('a  \nb'), '<p>a<br>\nb</p>\n');
  assert.equal(html('a\\\nb'), '<p>a<br>\nb</p>\n');
  assert.equal(html('a\n\n\nb'), '<p>a</p>\n<p>b</p>\n');
  assert.equal(html('  indented a little'), '<p>indented a little</p>\n');
  assert.equal(html('trailing   '), '<p>trailing</p>\n');
});

test('emphasis, strong, strikethrough and their edge cases', () => {
  assert.equal(inline('*a* _b_ **c** __d__'), '<em>a</em> <em>b</em> <strong>c</strong> <strong>d</strong>');
  assert.equal(inline('***both***'), '<em><strong>both</strong></em>');
  assert.equal(inline('*a **b** c*'), '<em>a <strong>b</strong> c</em>');
  assert.equal(inline('snake_case_name'), 'snake_case_name');
  assert.equal(inline('2 * 3 * 4'), '2 * 3 * 4');
  assert.equal(inline('a * b*'), 'a * b*');
  assert.equal(inline('in*tra*word'), 'in<em>tra</em>word');
  assert.equal(inline('~~gone~~ and ~one~'), '<del>gone</del> and <del>one</del>');
  assert.equal(inline('a ~~~three~~~ b'), 'a ~~~three~~~ b');
  assert.equal(inline('**unclosed'), '**unclosed');
  assert.equal(inline('\\*not em\\*'), '*not em*');
  assert.equal(inline('*[link](x)*'), '<em><a href="x">link</a></em>');
});

test('code spans, fenced and indented code', () => {
  assert.equal(inline('`a < b`'), '<code>a &lt; b</code>');
  assert.equal(inline('`` a`b ``'), '<code>a`b</code>');
  assert.equal(inline('` `` `'), '<code>``</code>');
  assert.equal(inline('`*not em*`'), '<code>*not em*</code>');
  assert.equal(inline('`unclosed'), '`unclosed');
  assert.equal(html('```js\nlet a = 1;\n```'), '<pre><code class="language-js">let a = 1;\n</code></pre>\n');
  assert.equal(html('~~~\n```\n~~~'), '<pre><code>```\n</code></pre>\n');
  assert.equal(html('````\ncode\n```\nmore\n````'), '<pre><code>code\n```\nmore\n</code></pre>\n');
  assert.equal(html('```\nruns to the end'), '<pre><code>runs to the end\n</code></pre>\n');
  assert.equal(html('  ```\n  a\n    b\n  ```'), '<pre><code>a\n  b\n</code></pre>\n');
  assert.equal(html('    code\n\n    more\n\npara'), '<pre><code>code\n\nmore\n</code></pre>\n<p>para</p>\n');
  assert.equal(html('para\n    not code'), '<p>para\nnot code</p>\n');
  assert.equal(html('\tTabbed'), '<pre><code>Tabbed\n</code></pre>\n');
});

test('block quotes: nesting and lazy lines', () => {
  assert.equal(html('> a\n> b'), '<blockquote>\n<p>a\nb</p>\n</blockquote>\n');
  assert.equal(html('> a\nlazy'), '<blockquote>\n<p>a\nlazy</p>\n</blockquote>\n');
  assert.equal(html('> > deep'), '<blockquote>\n<blockquote>\n<p>deep</p>\n</blockquote>\n</blockquote>\n');
  assert.equal(html('> # Head\n> - item'), '<blockquote>\n<h1 id="head">Head</h1>\n<ul>\n<li>item</li>\n</ul>\n</blockquote>\n');
  assert.equal(html('> a\n\nb'), '<blockquote>\n<p>a</p>\n</blockquote>\n<p>b</p>\n');
});

test('lists: tight, loose, ordered, nested, tasks', () => {
  assert.equal(html('- a\n- b'), '<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n');
  assert.equal(html('- a\n\n- b'), '<ul>\n<li>\n<p>a</p>\n</li>\n<li>\n<p>b</p>\n</li>\n</ul>\n');
  assert.equal(html('3. c\n4. d'), '<ol start="3">\n<li>c</li>\n<li>d</li>\n</ol>\n');
  assert.equal(html('1) a\n2) b'), '<ol>\n<li>a</li>\n<li>b</li>\n</ol>\n');
  assert.equal(html('- a\n  - b\n    - c'), '<ul>\n<li>a\n<ul>\n<li>b\n<ul>\n<li>c</li>\n</ul>\n</li>\n</ul>\n</li>\n</ul>\n');
  assert.equal(html('- a\n+ b'), '<ul>\n<li>a</li>\n</ul>\n<ul>\n<li>b</li>\n</ul>\n');
  assert.equal(html('- [ ] todo\n- [x] done\n- [X] also'), '<ul class="contains-task-list">\n<li class="task-list-item"><input type="checkbox" disabled> todo</li>\n<li class="task-list-item"><input type="checkbox" disabled checked> done</li>\n<li class="task-list-item"><input type="checkbox" disabled checked> also</li>\n</ul>\n');
  assert.equal(html('- [x]'), '<ul>\n<li>[x]</li>\n</ul>\n');
  assert.equal(html('- a\nlazy'), '<ul>\n<li>a\nlazy</li>\n</ul>\n');
  assert.equal(html('- a\n\n  second para'), '<ul>\n<li>\n<p>a</p>\n<p>second para</p>\n</li>\n</ul>\n');
  assert.equal(html('- a\n\n  ```\n  code\n  ```'), '<ul>\n<li>\n<p>a</p>\n<pre><code>code\n</code></pre>\n</li>\n</ul>\n');
  // An ordered list only interrupts a paragraph when it starts at 1.
  assert.equal(html('The year\n1999. was good'), '<p>The year\n1999. was good</p>\n');
  assert.equal(html('Steps:\n1. one'), '<p>Steps:</p>\n<ol>\n<li>one</li>\n</ol>\n');
  assert.equal(html('* * *'), '<hr>\n');
  assert.equal(html('- a\n- - -\n- b'), '<ul>\n<li>a</li>\n</ul>\n<hr>\n<ul>\n<li>b</li>\n</ul>\n');
});

test('links: inline, titles, angle brackets, nested parens, references', () => {
  assert.equal(inline('[a](http://x.y "T")'), '<a href="http://x.y" title="T">a</a>');
  assert.equal(inline("[a](http://x.y 'T')"), '<a href="http://x.y" title="T">a</a>');
  assert.equal(inline('[a](<my file.md>)'), '<a href="my%20file.md">a</a>');
  assert.equal(inline('[a](https://en.wikipedia.org/wiki/Foo_(bar))'), '<a href="https://en.wikipedia.org/wiki/Foo_(bar)">a</a>');
  assert.equal(inline('[a](http://x.y/ü)'), '<a href="http://x.y/%C3%BC">a</a>');
  assert.equal(inline('[a](http://x.y/%20ok)'), '<a href="http://x.y/%20ok">a</a>');
  assert.equal(inline('[a]()'), '<a href="">a</a>');
  assert.equal(inline('[a] (not a link)'), '[a] (not a link)');
  assert.equal(inline('[outer [inner](a)](b)'), '[outer <a href="a">inner</a>](b)');
  assert.equal(inline('![alt *em*](a.png)'), '<img src="a.png" alt="alt em">');
  assert.equal(inline('[![img](a.png)](b)'), '<a href="b"><img src="a.png" alt="img"></a>');
  assert.equal(html('[full][Ref] [collapsed][] [shortcut]\n\n[ref]: /r "Title"\n[collapsed]: /c\n[SHORTCUT]: </s s>'),
    '<p><a href="/r" title="Title">full</a> <a href="/c">collapsed</a> <a href="/s%20s">shortcut</a></p>\n');
  assert.equal(inline('[missing]'), '[missing]');
  assert.equal(html('[r]: /one\n[r]: /two\n\n[r]'), '<p><a href="/one">r</a></p>\n');
  assert.equal(html('[r]:\n/next-line\n\n[r]'), '<p><a href="/next-line">r</a></p>\n');
});

test('autolinks: <...>, emails and bare web addresses', () => {
  assert.equal(inline('<https://x.y/a?b>'), '<a href="https://x.y/a?b">https://x.y/a?b</a>');
  assert.equal(inline('<me@x.y>'), '<a href="mailto:me@x.y">me@x.y</a>');
  assert.equal(inline('see www.example.com.'), 'see <a href="http://www.example.com">www.example.com</a>.');
  assert.equal(inline('(https://x.example/a_(b))'), '(<a href="https://x.example/a_(b)">https://x.example/a_(b)</a>)');
  assert.equal(inline('go to https://x.example/path, now'), 'go to <a href="https://x.example/path">https://x.example/path</a>, now');
  assert.equal(inline('nothttps://x.example'), 'nothttps://x.example');
  assert.equal(inline('www.nodot'), '<a href="http://www.nodot">www.nodot</a>');
  assert.equal(inline('www. alone'), 'www. alone');
  assert.equal(inline('[text https://x.example](/a)'), '<a href="/a">text https://x.example</a>');
});

test('entities and escapes', () => {
  assert.equal(inline('&copy; &#169; &#xA9; &amp; &nbsp;x'), '© © © &amp; \u00a0x');
  assert.equal(inline('&bogus; & &#xZZ;'), '&amp;bogus; &amp; &amp;#xZZ;');
  assert.equal(inline('&#0;'), '�');
  assert.equal(inline('\\<b\\> \\[x\\] \\\\'), '&lt;b&gt; [x] \\');
  assert.equal(inline('\\a stays'), '\\a stays');
});

test('horizontal rules', () => {
  for (const md of ['---', '***', '___', ' - - -', '*  *  *  *']) assert.equal(html(md), '<hr>\n', md);
  assert.equal(html('--'), '<p>--</p>\n');
});

test('GitHub tables: alignment, escaped pipes, ragged rows', () => {
  assert.equal(
    html('| L | C | R | N |\n|:--|:-:|--:|---|\n| 1 | *2* | `a\\|b` | x |\n| short |'),
    '<table>\n<thead>\n<tr><th style="text-align:left">L</th><th style="text-align:center">C</th><th style="text-align:right">R</th><th>N</th></tr>\n</thead>\n<tbody>\n'
      + '<tr><td style="text-align:left">1</td><td style="text-align:center"><em>2</em></td><td style="text-align:right"><code>a|b</code></td><td>x</td></tr>\n'
      + '<tr><td style="text-align:left">short</td><td style="text-align:center"></td><td style="text-align:right"></td><td></td></tr>\n</tbody>\n</table>\n',
  );
  assert.equal(html('a | b\n--|--\n1 | 2'), '<table>\n<thead>\n<tr><th>a</th><th>b</th></tr>\n</thead>\n<tbody>\n<tr><td>1</td><td>2</td></tr>\n</tbody>\n</table>\n');
  assert.equal(html('| a | b |\n| --- |'), '<p>| a | b |\n| --- |</p>\n');
  assert.match(html('Intro line\n| a |\n| - |\n| 1 |'), /^<p>Intro line<\/p>\n<table>/);
  assert.match(html('| a |\n| - |\n| 1 |\n\nafter'), /<\/table>\n<p>after<\/p>\n$/);
});

test('Markdown to plain text keeps the reading order and drops the markup', () => {
  const md = '# Title\n\nSome *em* and **strong** with `code` and [a link](https://x.example).\n\n## Part\n\n- one\n- [x] two\n  1. nested\n\n> quoted\n\n```\ncode block\n```\n\n| A | Bee |\n|---|----:|\n| 1 | 22 |\n\n---\n\n![a picture](p.png) <https://auto.example> <b>raw</b>';
  assert.equal(markdownToText(md), [
    'Title', '=====', '',
    'Some em and strong with code and a link (https://x.example).', '',
    'Part', '----', '',
    '- one', '- [x] two', '  1. nested', '',
    '> quoted', '',
    '    code block', '',
    'A  Bee', '-  ---', '1   22', '',
    '----------', '',
    'a picture https://auto.example <b>raw</b>', '',
  ].join('\n'));
  assert.equal(markdownToText(''), '');
});

test('a whole document renders end to end', () => {
  const md = '# Notes\n\nIntro with a [link](https://x.example).\n\n- a\n- b\n\n```sh\necho hi\n```\n';
  assert.equal(html(md), '<h1 id="notes">Notes</h1>\n<p>Intro with a <a href="https://x.example">link</a>.</p>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n<pre><code class="language-sh">echo hi\n</code></pre>\n');
  // Windows line endings read the same.
  assert.equal(html(md.replace(/\n/g, '\r\n')), html(md));
});

test('parseInline gives a plain tree', () => {
  assert.deepEqual(parseInline('a *b* `c`'), [{ t: 'text', v: 'a ' }, { t: 'em', c: [{ t: 'text', v: 'b' }] }, { t: 'text', v: ' ' }, { t: 'code', v: 'c' }]);
});

// ---------------------------------------------------------------------------------------------
// Hostile sizes and shapes: no stack overflows, no slow paths.

test('deep nesting and pathological input finish quickly without crashing', () => {
  const cases = {
    nestedEmphasis: `${'*a '.repeat(20000)}x${' a*'.repeat(20000)}`,
    nestedStrong: `${'***a '.repeat(5000)}x${' a***'.repeat(5000)}`,
    nestedImages: `${'!['.repeat(20000)}x${'](a)'.repeat(20000)}`,
    brackets: `${'['.repeat(50000)}a${']'.repeat(50000)}`,
    stars: '*a'.repeat(50000),
    underscores: '_a _'.repeat(30000),
    backticks: '`a``b```c'.repeat(20000),
    angles: '<'.repeat(100000),
    ampersands: '&'.repeat(100000),
    quotes: `${'>'.repeat(20000)} a`,
    lists: `${'- '.repeat(5000)}a`,
    indentedLists: Array.from({ length: 2000 }, (_, i) => `${' '.repeat(i * 2)}- a`).join('\n'),
    parens: `[a](${'('.repeat(50000)})`,
    table: `| a | b |\n|---|---|\n${'| 1 | 2 |\n'.repeat(30000)}`,
    bareLinks: 'www.a.com '.repeat(30000),
    refs: '[a]: /x\n'.repeat(20000) + '[a]'.repeat(20000),
  };
  for (const [name, md] of Object.entries(cases)) {
    const t = Date.now();
    const r = markdownToHtml(md);
    markdownToText(md);
    assert.ok(Date.now() - t < 5000, `${name} took ${Date.now() - t} ms`);
    if (md.length < 200000) assertSafeHtml(r.html, name);
  }
});

test('a big ordinary document (about 1.7 MB) renders in good time', () => {
  const md = '# Head\n\nSome *em* and **strong** with `code` and [link](http://x.y).\n\n- item\n- item\n\n'.repeat(20000);
  const t = Date.now();
  const out = html(md);
  assert.ok(Date.now() - t < 8000, `took ${Date.now() - t} ms`);
  assert.equal(out.match(/<h1 /g).length, 20000);
  assert.ok(out.includes('<h1 id="head-19999">'));
});

// ---------------------------------------------------------------------------------------------
// Review fixes (regressions)

test('privacy: pictures from the web are left out by default, their description kept', () => {
  const remote = ['https://evil.example/pixel.png', 'http://evil.example/p.png', 'HTTPS://EVIL.EXAMPLE/p', '//evil.example/p.png', '/\\evil.example/p.png', '&#47;&#47;evil.example/p.png', ' //evil.example/p.png', '%2F%2Fevil.example/p.png'];
  for (const url of remote) {
    const md = `![tracker](${url})`;
    const r = markdownToHtml(md);
    assert.doesNotMatch(r.html, /<img/, md);
    assert.match(r.html, /tracker/, md);
    assert.equal(r.remote, 1, md);
    assertSafeHtml(r.html, md);
  }
  // Pictures beside the page stay.
  assert.equal(inline('![cat](cat.png)'), '<img src="cat.png" alt="cat">');
  assert.equal(inline('![cat](./img/cat.png)'), '<img src="./img/cat.png" alt="cat">');
  // Asked for, web pictures stay.
  assert.equal(markdownToHtml('![t](https://x.example/p.png)', { remoteImages: true }).html, '<p><img src="https://x.example/p.png" alt="t"></p>\n');
  // Links to other sites are fine as links, protocol-relative ones included.
  assert.equal(inline('[x](//x.example/a)'), '<a href="//x.example/a">x</a>');
});

test('isRemoteUrl', async () => {
  const { isRemoteUrl } = await import('../public/convert/html-text.js');
  for (const u of ['http://a', 'https://a', '//a', '\\\\a', '/\\a', '\\/a', ' //a', '&#47;&#47;a', 'HTTP://A']) assert.equal(isRemoteUrl(u), true, u);
  for (const u of ['a.png', '/a.png', './a', '../a', '#x', '?q', 'mailto:a@b', '']) assert.equal(isRemoteUrl(u), false, u);
});

/** Runs fn and fails if it takes more than `ms` milliseconds. */
function quick(label, fn, ms = 2000) {
  const t = performance.now();
  const r = fn();
  const took = performance.now() - t;
  assert.ok(took < ms, `${label} took ${Math.round(took)} ms`);
  return r;
}

test('long runs of spaces and tabs stay linear (no regex backtracking)', () => {
  const sp = ' '.repeat(80000);
  const tab = '\t'.repeat(80000);
  for (const ws of [sp, tab, ' \t'.repeat(40000)]) {
    quick('ATX heading', () => markdownToHtml(`# a${ws}b`));
    quick('ATX heading, closing hashes', () => markdownToHtml(`# a${ws}#`));
    quick('paragraph', () => markdownToHtml(`a${ws}b`));
    quick('paragraph line break', () => markdownToHtml(`a${ws}b\nc`));
    quick('reference definition', () => markdownToHtml(`[a]: b${ws}x`));
    quick('reference definition with title', () => markdownToHtml(`[a]: b${ws}"t"x`));
    quick('table delimiter row', () => markdownToHtml(`a|b\n-${ws}x`));
    quick('to text', () => markdownToText(`a${ws}b`));
    quick('table cell to text', () => markdownToText(`a|b\n-|-\nx${ws}\ny|z`));
    quick('hr', () => markdownToHtml(`- - -${ws}x`));
  }
  quick('bare link punctuation', () => markdownToHtml(`www.a.b${'.'.repeat(80000)}x`));
  quick('bare link entities', () => markdownToHtml(`www.a.b/${'&a;'.repeat(30000)}`));
  quick('bare link parens', () => markdownToHtml(`www.a.b/${')'.repeat(80000)}`));
  // Behaviour is unchanged by the rewrite.
  assert.equal(html('# Title   ##   '), '<h1 id="title">Title</h1>\n');
  assert.equal(html('# Title#'), '<h1 id="title">Title#</h1>\n');
  assert.equal(html('# ##'), '<h1 id="section"></h1>\n');
  assert.equal(html('[r]: /u\n  "T"\n\n[r]'), '<p><a href="/u" title="T">r</a></p>\n');
  assert.equal(html('[r]: /u "T" junk\n\n[r]'), '<p>[r]: /u &quot;T&quot; junk</p>\n<p>[r]</p>\n');
  assert.equal(inline('see https://x.example/a&b;.'), 'see <a href="https://x.example/a">https://x.example/a</a>&amp;b;.');
  assert.equal(inline('see https://x.example/a&amp;b;.'), 'see <a href="https://x.example/a&amp;amp;b;">https://x.example/a&amp;amp;b;</a>.');
});

test('many brackets before many links stay linear', () => {
  const md = `${'['.repeat(80000)}${'[a](b)'.repeat(80000)}`;
  const out = quick('brackets', () => html(md), 3000);
  assert.equal(out.match(/<a href="b">a<\/a>/g).length, 80000);
  // Links still can't contain links; images can.
  assert.equal(inline('[a [b](c) d](e)'), '[a <a href="c">b</a> d](e)');
  assert.equal(inline('![a ![b](c) d](e)'), '<img src="e" alt="a b d">');
});

test('a 200,000-row table renders to HTML and to text', () => {
  const md = `a|b\n-|-\n${'x|y\n'.repeat(200000)}`;
  const text = quick('to text', () => markdownToText(md), 8000);
  assert.equal(text.split('\n').length, 200003); // header, dashes, rows, final newline
  const out = quick('to HTML', () => html(md), 8000);
  assert.equal(out.match(/<tr>/g).length, 200001);
});
