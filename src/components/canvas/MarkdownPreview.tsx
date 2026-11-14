import type { ElementType, ReactNode } from "react";

const headingTags = ["h1", "h2", "h3", "h4", "h5", "h6"] as const satisfies readonly ElementType[];

interface ListLine {
  indent: number;
  ordered: boolean;
  start: number;
  content: string;
}

interface ListBlock {
  ordered: boolean;
  start: number;
  items: ListItem[];
}

interface ListItem {
  content: string;
  children: ListBlock[];
}

export function MarkdownPreview({ source }: { source: string }) {
  if (!source.trim()) {
    return (
      <div className="text-node-empty">
        <span>双击编辑正文</span>
      </div>
    );
  }
  return <div className="markdown-preview">{renderBlocks(source)}</div>;
}

function renderBlocks(source: string) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let paragraph: string[] = [];
  let quote: string[] = [];
  let list: ListLine[] | null = null;

  const flushParagraph = () => {
    if (!paragraph.length) return;
    blocks.push(<p key={`p-${blocks.length}`}>{renderInline(paragraph.join(" "))}</p>);
    paragraph = [];
  };
  const flushQuote = () => {
    if (!quote.length) return;
    blocks.push(
      <blockquote key={`q-${blocks.length}`}>{renderInline(quote.join(" "))}</blockquote>,
    );
    quote = [];
  };
  const flushList = () => {
    if (!list) return;
    const prefix = `list-${blocks.length}`;
    for (const [index, block] of buildListBlocks(list).entries()) {
      blocks.push(renderListBlock(block, `${prefix}-${index}`));
    }
    list = null;
  };
  const flushAll = () => {
    flushParagraph();
    flushQuote();
    flushList();
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    const blockquote = /^>\s?(.*)$/.exec(line);
    const listItem = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(line);
    if (!line.trim()) {
      if (list && shouldContinueList(lines, index + 1, list[0]!.ordered)) {
        continue;
      }
      flushAll();
      continue;
    }
    if (heading) {
      flushAll();
      const level = heading[1]!.length;
      const content = renderInline(heading[2]!);
      const Tag = headingTags[level - 1]!;
      blocks.push(<Tag key={`h-${blocks.length}`}>{content}</Tag>);
      continue;
    }
    if (blockquote) {
      flushParagraph();
      flushList();
      quote.push(blockquote[1]!);
      continue;
    }
    if (listItem) {
      flushParagraph();
      flushQuote();
      const marker = listItem[2]!;
      list ??= [];
      list.push({
        indent: listItem[1]!.replace(/\t/g, "    ").length,
        ordered: marker.endsWith("."),
        start: Number.parseInt(marker, 10),
        content: listItem[3]!,
      });
      continue;
    }
    flushQuote();
    flushList();
    paragraph.push(line);
  }
  flushAll();
  return blocks;
}

function shouldContinueList(lines: string[], startIndex: number, rootOrdered: boolean) {
  for (let index = startIndex; index < lines.length; index++) {
    const candidate = lines[index]!;
    if (!candidate.trim()) continue;
    const match = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(candidate);
    if (!match) return false;
    return match[1]!.length > 0 || match[2]!.endsWith(".") === rootOrdered;
  }
  return false;
}

function buildListBlocks(lines: ListLine[]) {
  const roots: ListBlock[] = [];
  const stack: Array<{ indent: number; block: ListBlock; parentItem: ListItem | null }> = [];
  for (const line of lines) {
    while (stack.length && line.indent < stack[stack.length - 1]!.indent) {
      stack.pop();
    }
    const frame = stack[stack.length - 1];
    if (!frame) {
      const block: ListBlock = { ordered: line.ordered, start: line.start, items: [] };
      roots.push(block);
      stack.push({ indent: line.indent, block, parentItem: null });
      block.items.push({ content: line.content, children: [] });
      continue;
    }
    if (line.indent > frame.indent) {
      const parentItem = frame.block.items[frame.block.items.length - 1]!;
      const block: ListBlock = { ordered: line.ordered, start: line.start, items: [] };
      parentItem.children.push(block);
      stack.push({ indent: line.indent, block, parentItem });
      block.items.push({ content: line.content, children: [] });
      continue;
    }
    if (frame.block.ordered !== line.ordered) {
      const block: ListBlock = { ordered: line.ordered, start: line.start, items: [] };
      if (frame.parentItem) {
        frame.parentItem.children.push(block);
      } else {
        roots.push(block);
      }
      stack.pop();
      stack.push({ indent: line.indent, block, parentItem: frame.parentItem });
      block.items.push({ content: line.content, children: [] });
      continue;
    }
    frame.block.items.push({ content: line.content, children: [] });
  }
  return roots;
}

function renderListBlock(block: ListBlock, key: string): ReactNode {
  const items = block.items.map((item, index) => (
    <li key={`${key}-${index}`}>
      {renderInline(item.content)}
      {item.children.map((child, childIndex) =>
        renderListBlock(child, `${key}-${index}-${childIndex}`),
      )}
    </li>
  ));
  return block.ordered ? (
    <ol key={key} start={block.start === 1 ? undefined : block.start}>
      {items}
    </ol>
  ) : (
    <ul key={key}>{items}</ul>
  );
}

function renderInline(source: string) {
  const parts: ReactNode[] = [];
  const pattern = /(\*\*[^*]+\*\*|\*[^*]+\*|_[^_]+_|`[^`]+`)/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    if (match.index > cursor) parts.push(source.slice(cursor, match.index));
    const value = match[0];
    if (value.startsWith("**")) {
      parts.push(<strong key={`b-${match.index}`}>{value.slice(2, -2)}</strong>);
    } else if (value.startsWith("`")) {
      parts.push(<code key={`c-${match.index}`}>{value.slice(1, -1)}</code>);
    } else {
      parts.push(<em key={`i-${match.index}`}>{value.slice(1, -1)}</em>);
    }
    cursor = match.index + value.length;
  }
  if (cursor < source.length) parts.push(source.slice(cursor));
  return parts;
}
