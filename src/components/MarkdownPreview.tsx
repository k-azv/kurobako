import MarkdownIt from "markdown-it";
import { Fragment, memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ImageIcon } from "@/components/ui/icons";
import { useLocale } from "@/lib/i18n";
import { cn } from "@/lib/utils";

const markdown = new MarkdownIt({
  html: false,
  breaks: false,
  linkify: true,
  typographer: false,
});

type MarkdownToken = ReturnType<typeof markdown.parse>[number];

export const MarkdownPreview = memo(function MarkdownPreview({
  source,
  selectable = true,
  clamp = !selectable,
}: {
  source: string;
  selectable?: boolean;
  clamp?: boolean;
}): React.JSX.Element {
  const { messages } = useLocale();
  const previewRef = useRef<HTMLDivElement>(null);
  const [overflowing, setOverflowing] = useState(false);
  const empty = !source.trim();
  const content = useMemo(
    () => (empty ? null : renderTokenSequence(markdown.parse(source, {}), "root", selectable)),
    [empty, selectable, source],
  );

  useLayoutEffect(() => {
    if (selectable || empty) {
      setOverflowing(false);
      return;
    }
    const element = previewRef.current;
    if (!element) return;
    const measure = () => {
      setOverflowing(element.scrollHeight > element.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [clamp, empty, selectable, source]);

  if (empty) {
    return (
      <div
        className={cn(
          "grid min-h-[94px] place-items-center text-[11.5px] text-ink-muted",
          selectable ? "select-text" : "select-none",
          !selectable && !clamp && "flex-1",
        )}
      >
        <span>{messages.sharedMarkdownDoubleClickToEdit()}</span>
      </div>
    );
  }
  return (
    <div
      ref={selectable ? undefined : previewRef}
      className={cn(
        "markdown-preview",
        selectable
          ? "select-text"
          : cn(
              // 自适应态父容器仅有 max-height，使用 shrink 避免 flex-1 的 0% 基准折叠内容高度
              "min-h-0 overflow-hidden select-none",
              clamp ? "markdown-preview--clamped shrink" : "flex-1",
              overflowing && "markdown-preview--faded",
            ),
      )}
    >
      {content}
    </div>
  );
});

function MarkdownImage({
  src,
  alt,
  title,
}: {
  src: string;
  alt: string;
  title?: string;
}): React.JSX.Element {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || failedSrc === src) {
    return (
      <span
        className="inline-flex max-w-full items-center gap-1.5 rounded-xs border border-border-subtle bg-sunken px-2 py-1 text-[11px] text-ink-muted"
        role="img"
        aria-label={alt || title || src}
      >
        <ImageIcon className="flex-none" size={12} aria-hidden="true" />
        <span className="truncate">{alt || title || src}</span>
      </span>
    );
  }
  return (
    <img
      src={src}
      alt={alt}
      title={title}
      loading="lazy"
      decoding="async"
      className="max-w-full rounded-sm border border-border-subtle"
      onError={() => setFailedSrc(src)}
    />
  );
}

function renderTokenSequence(
  tokens: MarkdownToken[],
  keyPrefix: string,
  selectable: boolean,
): ReactNode[] {
  const rendered: ReactNode[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.nesting === 1) {
      const closeIndex = findClosingToken(tokens, index);
      const children = tokens.slice(index + 1, closeIndex);
      rendered.push(renderOpenToken(token, children, `${keyPrefix}-${index}`, selectable));
      index = closeIndex + 1;
      continue;
    }
    if (token.nesting === 0) {
      rendered.push(renderStandaloneToken(token, `${keyPrefix}-${index}`, selectable));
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

function renderOpenToken(
  token: MarkdownToken,
  children: MarkdownToken[],
  key: string,
  selectable: boolean,
): ReactNode {
  const content = renderTokenSequence(children, key, selectable);
  switch (token.type) {
    case "paragraph_open":
      return token.hidden ? (
        <Fragment key={key}>{content}</Fragment>
      ) : (
        <p
          key={key}
          className="mt-0 mb-[7px] last:mb-0 text-[12.5px] leading-[1.6] text-ink-secondary"
        >
          {content}
        </p>
      );
    case "heading_open":
      return <Fragment key={key}>{renderHeading(token.tag, content)}</Fragment>;
    case "blockquote_open":
      return (
        <blockquote
          key={key}
          className="mt-0 mb-[7px] last:mb-0 border-l-2 border-border-emphasis pl-[9px] text-[11.5px] leading-[1.55] text-ink-muted"
        >
          {content}
        </blockquote>
      );
    case "bullet_list_open":
      return (
        <ul key={key} className="mt-0 mb-[7px] last:mb-0 pl-[17px]">
          {content}
        </ul>
      );
    case "ordered_list_open":
      return (
        <ol key={key} start={orderedListStart(token)} className="mt-0 mb-[7px] last:mb-0 pl-[17px]">
          {content}
        </ol>
      );
    case "list_item_open":
      return (
        <li key={key} className="text-xs leading-[1.55] text-ink-secondary">
          {content}
        </li>
      );
    case "strong_open":
      return (
        <strong key={key} className="font-semibold text-ink-primary">
          {content}
        </strong>
      );
    case "em_open":
      return (
        <em key={key} className="italic text-ink-secondary">
          {content}
        </em>
      );
    case "s_open":
      return (
        <del key={key} className="line-through text-ink-muted">
          {content}
        </del>
      );
    case "link_open":
      if (!selectable) {
        return (
          <a
            key={key}
            tabIndex={-1}
            aria-disabled="true"
            className="pointer-events-none text-ink-primary/85 underline decoration-border-emphasis underline-offset-2"
          >
            {content}
          </a>
        );
      }
      return (
        <a
          key={key}
          href={token.attrGet("href") ?? undefined}
          title={token.attrGet("title") ?? undefined}
          target="_blank"
          rel="noreferrer"
          className="rounded-micro text-ink-primary/85 underline decoration-border-emphasis underline-offset-2 transition-colors duration-160 ease-optical hover:text-ink-primary hover:decoration-ink-primary"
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
      return (
        <h1 className="mt-0 mb-2 text-[16px] font-semibold leading-[1.3] tracking-[-0.01em] text-ink-primary">
          {content}
        </h1>
      );
    case "h2":
      return (
        <h2 className="mt-0 mb-1.5 text-[14.5px] font-semibold leading-[1.35] text-ink-primary">
          {content}
        </h2>
      );
    case "h3":
      return (
        <h3 className="mt-0 mb-1.5 text-[13px] font-semibold leading-[1.4] text-ink-primary">
          {content}
        </h3>
      );
    case "h4":
      return (
        <h4 className="mt-0 mb-1 text-[12px] font-semibold leading-[1.4] text-ink-primary">
          {content}
        </h4>
      );
    case "h5":
      return (
        <h5 className="mt-0 mb-1 text-[11px] font-semibold leading-[1.4] text-ink-secondary">
          {content}
        </h5>
      );
    default:
      return (
        <h6 className="mt-0 mb-1 text-[11px] font-semibold leading-[1.4] text-ink-secondary">
          {content}
        </h6>
      );
  }
}

function orderedListStart(token: MarkdownToken) {
  const start = Number(token.attrGet("start") ?? "1");
  return Number.isFinite(start) ? start : 1;
}

function renderStandaloneToken(token: MarkdownToken, key: string, selectable: boolean): ReactNode {
  switch (token.type) {
    case "inline":
      return (
        <Fragment key={key}>{renderTokenSequence(token.children ?? [], key, selectable)}</Fragment>
      );
    case "text":
    case "html_inline":
    case "html_block":
      return token.content;
    case "code_inline":
      return (
        <code
          key={key}
          className="rounded-xs bg-input px-1 py-px font-mono text-[11px] text-ink-primary"
        >
          {token.content}
        </code>
      );
    case "code_block":
    case "fence":
      return (
        <pre
          key={key}
          tabIndex={selectable ? 0 : undefined}
          className="markdown-code-block mt-0 mb-[7px] last:mb-0 overflow-x-auto rounded-sm bg-sunken p-2.5 font-mono text-[11px] leading-[1.55] text-ink-primary"
        >
          <code className="bg-transparent p-0 font-mono text-[11px] text-inherit">
            {token.content}
          </code>
        </pre>
      );
    case "hardbreak":
      return <br key={key} />;
    case "softbreak":
      return " ";
    case "hr":
      return <hr key={key} className="my-3 h-px border-0 bg-border-subtle" />;
    case "image":
      return (
        <MarkdownImage
          key={key}
          src={token.attrGet("src") ?? ""}
          alt={token.content}
          title={token.attrGet("title") ?? undefined}
        />
      );
    default:
      return null;
  }
}
