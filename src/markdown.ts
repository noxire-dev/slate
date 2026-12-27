import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightCode, type Highlighter } from "@lezer/highlight";
import DOMPurify from "dompurify";
import { marked, type Token, type TokensList } from "marked";

/** About a screenful or two. The first piece is on screen before the rest is built. */
const PIECE = 24_000;
/** Longer than this, blocks off screen are left without layout until they are scrolled near. */
const LONG = 100_000;

/** A document being read. It fills in from the top; `finish` builds whatever is still missing at once. */
export interface Page {
  el: HTMLElement;
  finish(): void;
}

/** Renders markdown into a page. The start is there when this returns, the rest follows between frames. */
export function renderPage(source: string, highlighter: Highlighter): Page {
  const el = document.createElement("div");
  el.className = source.length > LONG ? "page long" : "page";
  const pieces = split(marked.lexer(source, { gfm: true }));
  const taken = new Set<string>();
  // Code is coloured when it comes near the screen. Colours don't change its size, so nothing moves.
  const near = new IntersectionObserver(
    (entries) => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        near.unobserve(target);
        void highlight(target as HTMLElement, target.className.slice("language-".length), highlighter);
      }
    },
    { rootMargin: "800px" },
  );
  let next = 0;
  const add = () => {
    const piece = renderPiece(pieces[next++], taken);
    const code = piece.querySelectorAll("pre > code[class^='language-']");
    el.append(piece);
    for (const block of code) near.observe(block);
  };
  const more = () => {
    const until = performance.now() + 8;
    while (next < pieces.length && performance.now() < until) add();
    if (next < pieces.length) setTimeout(more);
  };
  if (pieces.length) add();
  setTimeout(more);
  return {
    el,
    finish() {
      while (next < pieces.length) add();
    },
  };
}

/** Top-level blocks in groups of about PIECE characters. */
export function split(tokens: TokensList | Token[]): Token[][] {
  // Raw HTML can open in one block and close in a later one (<details>), so it has to be sanitised whole.
  if (tokens.some((token) => token.type === "html")) return [tokens];
  const pieces: Token[][] = [];
  let size = PIECE;
  for (const token of tokens) {
    if (size >= PIECE) (pieces.push([]), (size = 0));
    pieces.at(-1)!.push(token);
    size += token.raw.length;
  }
  return pieces;
}

/**
 * Markdown to DOM nodes that are safe to insert. The webview can read and write any file the
 * user can, so a script smuggled in through a README must never run: the HTML is sanitised here,
 * and the CSP forbids inline script as the second lock.
 */
function renderPiece(tokens: Token[], taken: Set<string>): DocumentFragment {
  const html = marked.parser(tokens, { gfm: true });
  const page = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ["style", "form", "button", "textarea", "select"],
    FORBID_ATTR: ["style", "id", "name"],
  });

  for (const heading of page.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    // GitHub's anchor rule, so the tables of contents agents write resolve.
    let id = (heading.textContent ?? "").trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s/g, "-");
    while (taken.has(id)) id += "-1";
    taken.add(id);
    heading.id = id;
  }
  for (const box of page.querySelectorAll("input")) box.disabled = true;
  // Our own buttons go in after DOMPurify has run, so a <button> in the document itself is still stripped.
  for (const pre of page.querySelectorAll("pre")) {
    const copy = document.createElement("button");
    copy.className = "copy";
    copy.type = "button";
    copy.textContent = "Copy";
    copy.ariaLabel = "Copy code";
    pre.append(copy);
  }
  // `src/session.ts:120`, the way agents cite code, becomes a link to that line.
  for (const code of page.querySelectorAll(":not(pre) > code")) {
    if (code.closest("a") || !lineReference(code.textContent ?? "")) continue;
    const link = document.createElement("a");
    link.href = encodeURI(code.textContent!.replace(/\\/g, "/"));
    code.replaceWith(link);
    link.append(code);
  }
  return page;
}

/** "src/a.ts:12" or "src/a.ts:12:5" as a path and a line. Null for anything else, "example.com:80" included. */
export function lineReference(text: string): { path: string; line: number } | null {
  const match = /^((?:[a-z]:[\\/])?[^\s:*?"<>|]*[^\s:*?"<>|.\\/]\.[a-z][a-z0-9]*):(\d+)(?::\d+|-\d+)?$/i.exec(text);
  return match && !/\.(com|net|org|local)$/i.test(match[1]) ? { path: match[1], line: Number(match[2]) } : null;
}

async function highlight(block: HTMLElement, name: string, highlighter: Highlighter) {
  const support = await LanguageDescription.matchLanguageName(languages, name, true)?.load().catch(() => null);
  if (!support) return;
  const code = block.textContent ?? "";
  const out = document.createDocumentFragment();
  highlightCode(
    code,
    support.language.parser.parse(code),
    highlighter,
    (text, classes) => {
      const node = classes ? Object.assign(document.createElement("span"), { className: classes }) : null;
      out.append(node ? (node.append(text), node) : text);
    },
    () => out.append("\n"),
  );
  block.replaceChildren(out);
}

/** Resolves a link found in a markdown file at `from` to an absolute Windows or POSIX path. */
export function resolveLink(from: string | null, href: string): string | null {
  if (!from) return null;
  try {
    const base = new URL(`file:///${from.replace(/\\/g, "/").replace(/^\//, "")}`);
    const path = decodeURIComponent(new URL(href.split("#")[0], base).pathname);
    return /^\/[A-Za-z]:/.test(path) ? path.slice(1).replace(/\//g, "\\") : path;
  } catch {
    return null;
  }
}
