/* Markdown renderer for the Superagent side panel.
   Model text is escaped before any markup is built, so the renderer can only
   ever emit the small HTML vocabulary declared below. */
(function () {
  "use strict";

  const TOKEN_OPEN = "\u0000";

  const mdEscape = (value) => String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

  const BLOCKQUOTE_LINE = /^&gt;[ \t]?(.*)$/;
  const HORIZONTAL_RULE = /^(?:-{3,}|\*{3,}|_{3,})$/;
  const HEADING_LINE = /^(#{1,6})[ \t]+(.+)$/;
  const ORDERED_ITEM = /^\d{1,9}[.)][ \t]+(.*)$/;
  const BULLET_ITEM = /^[-*+][ \t]+(.*)$/;
  const FENCE_TOKEN = /^\u0000FENCE(\d+)\u0000$/;
  const SAFE_URL = /^(?:https?:\/\/|chrome-extension:\/\/|file:\/\/)[^\s"'<>]*$/i;

  function isSafeUrl(url) {
    return SAFE_URL.test(String(url == null ? "" : url));
  }

  function renderCommandHint(rawCommand) {
    const command = String(rawCommand == null ? "" : rawCommand).replace(/\n+$/, "");
    return `<div class="mono-note command-hint" data-role="command">${mdEscape(command)}</div>`;
  }

  function renderFence(language, body) {
    const lang = String(language == null ? "" : language).trim();
    const command = String(body == null ? "" : body).replace(/\n+$/, "");
    if (lang === "run" || lang === "command") return renderCommandHint(command);
    if (!lang) return `<pre><code>${mdEscape(command)}</code></pre>`;
    return `<pre><code class="language-${lang}">${mdEscape(command)}</code></pre>`;
  }

  function renderInline(source) {
    let out = String(source == null ? "" : source);
    out = out.replace(/\[([^\]]{0,400})\]\(([^)\s]+)\)/g, (match, label, url) => {
      if (!isSafeUrl(url)) return match;
      return `<a href="${url}" target="_blank" rel="noreferrer noopener">${label}</a>`;
    });
    out = out.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
    out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,;:!?])/g, "$1<em>$2</em>");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    return out;
  }

  function splitRow(line) {
    return String(line)
      .replace(/^\s*\|/, "")
      .replace(/\|\s*$/, "")
      .split("|")
      .map((cell) => cell.trim());
  }

  function parseTable(lines, startIndex) {
    const headerLine = lines[startIndex].trim();
    if (headerLine.indexOf("|") === -1) return null;
    if (startIndex + 1 >= lines.length) return null;
    const separatorLine = lines[startIndex + 1].trim();
    if (separatorLine.indexOf("|") === -1) return null;
    const header = splitRow(headerLine);
    const separator = splitRow(separatorLine);
    if (header.length === 0 || separator.length === 0) return null;
    for (const cell of separator) {
      if (!/^:?-{2,}:?$/.test(cell)) return null;
    }
    const rows = [];
    let cursor = startIndex + 2;
    while (cursor < lines.length) {
      const rowLine = lines[cursor].trim();
      if (!rowLine || rowLine.indexOf("|") === -1) break;
      if (FENCE_TOKEN.test(rowLine)) break;
      rows.push(splitRow(rowLine));
      cursor += 1;
    }
    const head = "<thead><tr>" + header.map((cell) => "<th>" + renderInline(cell) + "</th>").join("") + "</tr></thead>";
    let body = "";
    if (rows.length > 0) {
      body = "<tbody>" + rows.map((cells) => {
        const slots = header.map((unused, column) => "<td>" + renderInline(cells[column] == null ? "" : cells[column]) + "</td>");
        return "<tr>" + slots.join("") + "</tr>";
      }).join("") + "</tbody>";
    }
    return { html: "<table>" + head + body + "</table>", nextIndex: cursor - 1 };
  }

  function renderBlocks(lines, fences) {
    const out = [];
    const paragraph = [];
    const quote = [];
    let listTag = "";

    const flushParagraph = () => {
      if (paragraph.length === 0) return;
      out.push("<p>" + paragraph.map(renderInline).join("<br>") + "</p>");
      paragraph.length = 0;
    };
    const flushQuote = () => {
      if (quote.length === 0) return;
      out.push("<blockquote>" + quote.map(renderInline).join("<br>") + "</blockquote>");
      quote.length = 0;
    };
    const closeList = () => {
      if (!listTag) return;
      out.push("</" + listTag + ">");
      listTag = "";
    };
    const openList = (tag) => {
      if (listTag === tag) return;
      closeList();
      out.push("<" + tag + ">");
      listTag = tag;
    };

    for (let index = 0; index < lines.length; index += 1) {
      const trimmed = lines[index].trim();
      if (!trimmed) {
        flushParagraph();
        closeList();
        flushQuote();
        continue;
      }

      const fenceMatch = trimmed.match(FENCE_TOKEN);
      if (fenceMatch) {
        flushParagraph();
        closeList();
        flushQuote();
        const fence = fences[Number(fenceMatch[1])];
        if (fence) out.push(renderFence(fence.lang, fence.body));
        continue;
      }

      const quoteMatch = trimmed.match(BLOCKQUOTE_LINE);
      if (quoteMatch) {
        flushParagraph();
        closeList();
        quote.push(quoteMatch[1]);
        continue;
      }
      flushQuote();

      if (HORIZONTAL_RULE.test(trimmed)) {
        flushParagraph();
        closeList();
        out.push("<hr>");
        continue;
      }

      const headingMatch = trimmed.match(HEADING_LINE);
      if (headingMatch) {
        flushParagraph();
        closeList();
        const level = Math.min(6, headingMatch[1].length + 2);
        out.push("<h" + level + ">" + renderInline(headingMatch[2].trim()) + "</h" + level + ">");
        continue;
      }

      const table = parseTable(lines, index);
      if (table) {
        flushParagraph();
        closeList();
        out.push(table.html);
        index = table.nextIndex;
        continue;
      }

      const orderedMatch = trimmed.match(ORDERED_ITEM);
      if (orderedMatch) {
        flushParagraph();
        openList("ol");
        out.push("<li>" + renderInline(orderedMatch[1]) + "</li>");
        continue;
      }

      const bulletMatch = trimmed.match(BULLET_ITEM);
      if (bulletMatch) {
        flushParagraph();
        openList("ul");
        out.push("<li>" + renderInline(bulletMatch[1]) + "</li>");
        continue;
      }

      closeList();
      paragraph.push(trimmed);
    }

    flushParagraph();
    closeList();
    flushQuote();
    return out.join("\n");
  }

  function restoreTokens(html, fences, inlineCodes) {
    let out = String(html).replace(/\u0000IC(\d+)\u0000/g, (match, index) => {
      const code = inlineCodes[Number(index)];
      return code == null ? "" : code;
    });
    out = out.replace(/\u0000FENCE(\d+)\u0000/g, (match, index) => {
      const fence = fences[Number(index)];
      return fence ? renderFence(fence.lang, fence.body) : "";
    });
    return out;
  }

  function render(markdown) {
    const source = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n");
    const fences = [];
    const withoutFences = source.replace(/```([A-Za-z0-9_+.-]*)[ \t]*\n([\s\S]*?)(?:```|$)/g, (match, language, body) => {
      fences.push({ lang: language || "", body: body });
      return TOKEN_OPEN + "FENCE" + (fences.length - 1) + TOKEN_OPEN;
    });

    const inlineCodes = [];
    let escaped = mdEscape(withoutFences).replace(/`([^`\n]+)`/g, (match, code) => {
      inlineCodes.push("<code>" + code + "</code>");
      return TOKEN_OPEN + "IC" + (inlineCodes.length - 1) + TOKEN_OPEN;
    });

    if (!escaped.trim()) return "";
    const html = renderBlocks(escaped.split("\n"), fences);
    return restoreTokens(html, fences, inlineCodes);
  }

  function plain(markdown) {
    let text = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n");
    text = text.replace(/```[A-Za-z0-9_+.-]*[ \t]*\n?/g, " ");
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
    text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
    text = text.replace(/`([^`]*)`/g, "$1");
    text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
    text = text.replace(/^\s{0,3}>\s?/gm, "");
    text = text.replace(/^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s+/gm, "");
    text = text.replace(/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/gm, " ");
    text = text.replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, " ");
    text = text.replace(/\|/g, " ");
    text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
    text = text.replace(/\*([^*\n]+)\*/g, "$1");
    text = text.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,;:!?])/g, "$1$2");
    text = text.replace(/\\([\\`*_{}[\]()#+\-.!>|])/g, "$1");
    return text.replace(/\s+/g, " ").trim();
  }

  window.SidepanelMarkdown = { render, plain };
})();
