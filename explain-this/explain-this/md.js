// Tiny, safe Markdown renderer + note exporters. Shared by content script and popup.
(function (g) {
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Inline formatting on raw text (escapes first). Code spans are protected.
  function inlineMd(raw) {
    return String(raw ?? '')
      .split(/(`[^`\n]+`)/)
      .map((part, i) => {
        if (i % 2 === 1) return `<code>${esc(part.slice(1, -1))}</code>`;
        return esc(part)
          .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
          .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
          .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      })
      .join('');
  }

  function codeBlock(code, lang) {
    return (
      `<div class="code"><div class="code-head"><span>${esc(lang || 'code')}</span>` +
      `<button class="copy-code" type="button">Copy</button></div>` +
      `<pre><code>${esc(code)}</code></pre></div>`
    );
  }

  function render(md) {
    const lines = String(md ?? '').replace(/\r/g, '').split('\n');
    let html = '';
    let list = null;
    let para = [];
    const flushPara = () => {
      if (para.length) html += `<p>${inlineMd(para.join(' '))}</p>`;
      para = [];
    };
    const flushList = () => {
      if (list) html += `</${list}>`;
      list = null;
    };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fence = line.match(/^\s*```\s*([\w+-]*)/);
      if (fence) {
        flushPara();
        flushList();
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
        html += codeBlock(buf.join('\n'), fence[1]);
        continue;
      }
      const h = line.match(/^(#{1,4})\s+(.*)/);
      if (h) {
        flushPara();
        flushList();
        const lvl = Math.min(h[1].length + 2, 6);
        html += `<h${lvl}>${inlineMd(h[2])}</h${lvl}>`;
        continue;
      }
      const ul = line.match(/^\s*[-*•]\s+(.*)/);
      const ol = line.match(/^\s*\d+[.)]\s+(.*)/);
      if (ul || ol) {
        flushPara();
        const type = ul ? 'ul' : 'ol';
        if (list !== type) {
          flushList();
          html += `<${type}>`;
          list = type;
        }
        html += `<li>${inlineMd((ul || ol)[1])}</li>`;
        continue;
      }
      if (!line.trim()) {
        flushPara();
        flushList();
        continue;
      }
      flushList();
      para.push(line.trim());
    }
    flushPara();
    flushList();
    return html;
  }

  // ---------- Markdown / Anki export ----------
  const quote = (s) =>
    String(s ?? '')
      .trim()
      .slice(0, 800)
      .split('\n')
      .map((l) => '> ' + l)
      .join('\n');

  function noteToMarkdown(n, idx) {
    const r = n.result || {};
    const out = [];
    out.push(`## ${idx != null ? idx + '. ' : ''}${r.title || 'Note'}`, '');
    out.push(quote(n.selection), '');
    if (n.url) out.push(`Source: [${n.pageTitle || n.url}](${n.url})${n.level ? ` · level: ${n.level}` : ''}`, '');
    if (r.explanation) out.push(r.explanation.trim(), '');
    if (r.analogy) out.push(`💡 *${r.analogy.trim()}*`, '');
    if (r.key_points && r.key_points.length) {
      out.push('**Key points**', '');
      r.key_points.forEach((p) => out.push(`- ${p}`));
      out.push('');
    }
    if (r.example && r.example.code) {
      out.push('```' + (r.example.language || ''), r.example.code.trimEnd(), '```', '');
    }
    if (r.flashcard && r.flashcard.q) {
      out.push(`**🃏 Flashcard** — Q: ${r.flashcard.q}`, '', `A: ${r.flashcard.a}`, '');
    }
    (n.followups || []).forEach((f) => {
      out.push(`**Q:** ${f.q}`, '', f.a.trim(), '');
    });
    return out.join('\n');
  }

  function sessionToMarkdown(title, notes) {
    const out = [`# Explain This — ${title}`, '', `_Exported ${new Date().toLocaleString()} · ${notes.length} notes_`, ''];
    notes.forEach((n, i) => out.push(noteToMarkdown(n, i + 1), '---', ''));
    const cards = notes.filter((n) => n.result && n.result.flashcard && n.result.flashcard.q);
    if (cards.length) {
      out.push('## 🃏 Flashcards', '');
      cards.forEach((n) => out.push(`- **${n.result.flashcard.q}** — ${n.result.flashcard.a}`));
      out.push('');
    }
    return out.join('\n');
  }

  function flashcardsTSV(notes) {
    const clean = (s) => String(s ?? '').replace(/\t/g, ' ').replace(/\r?\n/g, '<br>');
    return notes
      .filter((n) => n.result && n.result.flashcard && n.result.flashcard.q)
      .map((n) => `${clean(n.result.flashcard.q)}\t${clean(n.result.flashcard.a)}`)
      .join('\n');
  }

  g.ExplainMD = { esc, inlineMd, render, codeBlock, noteToMarkdown, sessionToMarkdown, flashcardsTSV };
})(self);
