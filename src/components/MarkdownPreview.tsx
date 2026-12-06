import MarkdownIt from "markdown-it";
import { Fragment, memo, useMemo, type ReactNode } from "react";

const markdown = new MarkdownIt({
  html: false,
  breaks: false,
  linkify: true,
  typographer: false,
});

type MarkdownToken = ReturnType<typeof markdown.parse>[number];

export const MarkdownPreview = memo(function MarkdownPreview({
  source,
}: {
  source: string;
}): React.JSX.Element {
  const empty = !source.trim();
  const content = useMemo(
    () => (empty ? null : renderTokenSequence(markdown.parse(source, {}), "root")),
    [empty, source],
  );
  if (empty) {
    return (
      <div className="text-node-empty">
        <span>双击编辑正文</span>
      </div>
    );
  }
  return <div className="markdown-preview">{content}</div>;
});

function renderTokenSequence(tokens: MarkdownToken[], keyPrefix: string): ReactNode[] {
  const rendered: ReactNode[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.nesting === 1) {
      const closeIndex = findClosingToken(tokens, index);
      const children = tokens.slice(index + 1, closeIndex);
      rendered.push(renderOpenToken(token, children, `${keyPrefix}-${index}`));
      index = closeIndex + 1;
      continue;
    }
    if (token.nesting === 0) {
      rendered.push(renderStandaloneToken(token, `${keyPrefix}-${index}`));
    }
    index += 1;
  }
  return rendered;
}

function findClosingToken(tokens: MarkdownToken[], startIndex: number) {
  let depth = 0;
  for (let index = startIndex; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.nesting === 1) depth += 1;
    if (token.nesting !== -1) continue;
    depth -= 1;
    if (depth === 0) return index;
  }
  return tokens.length - 1;
}

function renderOpenToken(token: MarkdownToken, children: MarkdownToken[], key: string): ReactNode {
  const content = renderTokenSequence(children, key);
  switch (token.type) {
    case "paragraph_open":
      return token.hidden ? <Fragment key={key}>{content}</Fragment> : <p key={key}>{content}</p>;
    case "heading_open":
      return <Fragment key={key}>{renderHeading(token.tag, content)}</Fragment>;
    case "blockquote_open":
      return <blockquote key={key}>{content}</blockquote>;
    case "bullet_list_open":
      return <ul key={key}>{content}</ul>;
    case "ordered_list_open":
      return (
        <ol key={key} start={orderedListStart(token)}>
          {content}
        </ol>
      );
    case "list_item_open":
      return <li key={key}>{content}</li>;
    case "strong_open":
      return <strong key={key}>{content}</strong>;
    case "em_open":
      return <em key={key}>{content}</em>;
    case "s_open":
      return <s key={key}>{content}</s>;
    case "link_open":
      return (
        <a
          key={key}
          href={token.attrGet("href") ?? undefined}
          title={token.attrGet("title") ?? undefined}
          target="_blank"
          rel="noreferrer"
        >
          {content}
        </a>
      );
    default:
      return <Fragment key={key}>{content}</Fragment>;
  }
}

function renderHeading(tag: string, content: ReactNode[]) {
  switch (tag) {
    case "h1":
      return <h1>{content}</h1>;
    case "h2":
      return <h2>{content}</h2>;
    case "h3":
      return <h3>{content}</h3>;
    case "h4":
      return <h4>{content}</h4>;
    case "h5":
      return <h5>{content}</h5>;
    default:
      return <h6>{content}</h6>;
  }
}

function orderedListStart(token: MarkdownToken) {
  const start = Number(token.attrGet("start") ?? "1");
  return Number.isFinite(start) ? start : 1;
}

function renderStandaloneToken(token: MarkdownToken, key: string): ReactNode {
  switch (token.type) {
    case "inline":
      return <Fragment key={key}>{renderTokenSequence(token.children ?? [], key)}</Fragment>;
    case "text":
    case "html_inline":
    case "html_block":
      return token.content;
    case "code_inline":
      return <code key={key}>{token.content}</code>;
    case "code_block":
    case "fence":
      return (
        <pre key={key}>
          <code>{token.content}</code>
        </pre>
      );
    case "hardbreak":
      return <br key={key} />;
    case "softbreak":
      return " ";
    case "hr":
      return <hr key={key} />;
    case "image":
      return (
        <img
          key={key}
          src={token.attrGet("src") ?? ""}
          alt={token.content}
          title={token.attrGet("title") ?? undefined}
          loading="lazy"
          decoding="async"
        />
      );
    default:
      return null;
  }
}
