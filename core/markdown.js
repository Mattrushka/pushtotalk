// A small, safe Markdown renderer for the team docs (web app). Everything is escaped first; only the markup
// produced here becomes HTML. Supports: # headings, paragraphs, - / 1. lists (two levels), > quotes, ``` code,
// `code`, **bold**, *italic*, [links](…), bare https URLs, --- rules, simple | tables |.
// Links: http(s) and mailto open in a new tab; relative links to other .md docs get data-doc="docs/…" so the app
// can open them in place. Anything else (javascript:, data:, …) is shown as text.
// Zero dependencies, no DOM: returns an HTML string.

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Resolves a relative doc link against the current doc's folder; null if it isn't a doc link. */
function resolveDoc(href, from) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#')) return null;
  const [pathPart] = href.split('#');
  if (!/\.md$/i.test(pathPart)) return null;
  const parts = pathPart.startsWith('/') ? [] : (from || 'docs/x.md').split('/').slice(0, -1);
  for (const seg of pathPart.replace(/^\//, '').split('/')) {
    if (seg === '..') parts.pop();
    else if (seg && seg !== '.') parts.push(seg);
  }
  const out = parts.join('/');
  return /^docs\/[A-Za-z0-9._/-]+\.md$/.test(out) && !out.includes('..') ? out : null;
}

function inline(src, from) {
  // code spans first, so nothing inside them is interpreted
  return String(src).split(/(`[^`\n]+`)/).map((part, i) => {
    if (i % 2 === 1) return `<code>${esc(part.slice(1, -1))}</code>`;
    const links = [];
    const hold = (html) => `\u0000${links.push(html) - 1}\u0000`;
    let s = part.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, href) => {
      const doc = resolveDoc(href, from);
      if (doc) return hold(`<a href="#" data-doc="${esc(doc)}">${esc(label)}</a>`);
      if (/^(https?:\/\/|mailto:)/i.test(href)) return hold(`<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`);
      return hold(esc(label));
    });
    s = s.replace(/\bhttps?:\/\/[^\s<>()\u0000]+[^\s<>().,;:!?'"\u0000]/g, (url) => hold(`<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`));
    s = esc(s)
      .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,;:!?])/g, '$1<em>$2</em>');
    return s.replace(/\u0000(\d+)\u0000/g, (m, n) => links[Number(n)]);
  }).join('');
}

const LIST_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;

function renderList(lines, from) {
  // lines: [{ indent, ordered, text }] — two levels: items indented more than the first start a sub-list
  const base = lines[0].indent;
  const tag = lines[0].ordered ? 'ol' : 'ul';
  let html = `<${tag}>`;
  let i = 0;
  while (i < lines.length) {
    const item = lines[i++];
    const sub = [];
    while (i < lines.length && lines[i].indent > base) sub.push(lines[i++]);
    html += `<li>${inline(item.text, from)}${sub.length ? renderList(sub, from) : ''}</li>`;
  }
  return `${html}</${tag}>`;
}

const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/** Markdown → safe HTML. from = the doc's own path (for relative links). */
export function renderMarkdown(src, { from = null } = {}) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const body = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
      const level = Math.min(6, m[1].length + 1); // the page title is the h1 of the view
      out.push(`<h${level}>${inline(m[2], from)}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
    if (/^>/.test(line)) {
      const body = [];
      while (i < lines.length && /^>/.test(lines[i])) body.push(lines[i++].replace(/^>\s?/, ''));
      out.push(`<blockquote>${renderMarkdown(body.join('\n'), { from })}</blockquote>`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push(`<table><thead><tr>${head.map((c) => `<th>${inline(c, from)}</th>`).join('')}</tr></thead>`
        + `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c, from)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      continue;
    }
    if (LIST_RE.test(line)) {
      const items = [];
      while (i < lines.length && (LIST_RE.test(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length))) {
        const lm = LIST_RE.exec(lines[i]);
        if (lm) items.push({ indent: lm[1].length, ordered: /\d/.test(lm[2]), text: lm[3] });
        else items[items.length - 1].text += ` ${lines[i].trim()}`; // continuation line
        i++;
      }
      out.push(renderList(items, from));
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(```|#{1,6}\s|>)/.test(lines[i]) && !LIST_RE.test(lines[i])) para.push(lines[i++]);
    out.push(`<p>${para.map((l) => inline(l, from)).join('<br>')}</p>`);
  }
  return out.join('\n');
}
