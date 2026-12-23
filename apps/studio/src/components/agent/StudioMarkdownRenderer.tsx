/**
 * ClinMesh-parity Editorial GFM Markdown Renderer for Medical Spatial Studio.
 *
 * Supports headings, paragraphs, nested unordered/ordered lists, GFM task lists,
 * GFM aligned data tables with horizontal scroll, blockquotes, horizontal rules,
 * inline formatting (bold, italic, strikethrough, inline code, safe http/https links),
 * and streaming-safe fenced code blocks with ReDoS-safe syntax highlighting & copy.
 */
import * as React from "react"
import { CheckIcon, CopyIcon, SquareCheckIcon, SquareIcon } from "lucide-react"
import { Button } from "@/components/ui/button"

type HighlightTokenKind =
  | "plain"
  | "comment"
  | "string"
  | "number"
  | "keyword"
  | "key"
  | "tag"

interface HighlightToken {
  readonly kind: HighlightTokenKind
  text: string
}

const KEYWORD_SETS: Readonly<Record<string, ReadonlySet<string>>> = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "default",
    "delete", "else", "export", "extends", "false", "finally", "for", "from", "function",
    "if", "import", "in", "instanceof", "interface", "let", "new", "null", "of", "readonly",
    "return", "static", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined",
    "var", "void", "while",
  ]),
  py: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "elif",
    "else", "except", "False", "finally", "for", "from", "if", "import", "in", "is", "lambda",
    "None", "not", "or", "pass", "raise", "return", "True", "try", "while", "with", "yield",
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "ON", "AS", "AND", "OR",
    "NOT", "IN", "IS", "NULL", "ORDER", "BY", "GROUP", "HAVING", "LIMIT", "INSERT", "INTO",
    "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "DISTINCT", "UNION",
    "select", "from", "where", "join", "left", "right", "inner", "on", "as", "and", "or",
    "not", "in", "is", "null", "order", "by", "group", "having", "limit",
  ]),
  sh: new Set([
    "if", "then", "else", "fi", "for", "do", "done", "case", "esac", "export", "local",
    "return", "exit", "true", "false", "pnpm", "npm", "npx", "uv", "git", "curl", "cd", "ls",
  ]),
  json: new Set(["true", "false", "null"]),
}

function normalizeLanguage(lang: string | null | undefined): string {
  const raw = (lang ?? "").trim().toLowerCase()
  if (raw === "ts" || raw === "tsx" || raw === "typescript" || raw === "jsx" || raw === "javascript") return "js"
  if (raw === "python") return "py"
  if (raw === "bash" || raw === "zsh" || raw === "shell" || raw === "powershell" || raw === "ps1") return "sh"
  if (raw === "jsonc" || raw === "dicom") return "json"
  if (raw === "xml" || raw === "svg") return "html"
  if (raw === "yml") return "yaml"
  return raw
}

export function tokenizeCodeLine(
  line: string,
  rawLang: string | null | undefined,
): HighlightToken[] {
  const lang = normalizeLanguage(rawLang)
  if (line.length === 0 || lang === "" || lang === "text" || lang === "txt") {
    return [{ kind: "plain", text: line }]
  }

  const keywords = KEYWORD_SETS[lang]
  const tokens: HighlightToken[] = []
  let i = 0
  const n = line.length

  const push = (kind: HighlightTokenKind, text: string) => {
    if (text.length === 0) return
    const prev = tokens[tokens.length - 1]
    if (prev && prev.kind === kind) {
      prev.text += text
    } else {
      tokens.push({ kind, text })
    }
  }

  while (i < n) {
    const ch = line[i]!
    const next = line[i + 1]

    if ((lang === "js" || lang === "css" || lang === "json") && ch === "/" && next === "/") {
      push("comment", line.slice(i))
      break
    }
    if ((lang === "py" || lang === "sh" || lang === "yaml") && ch === "#") {
      push("comment", line.slice(i))
      break
    }
    if (lang === "sql" && ch === "-" && next === "-") {
      push("comment", line.slice(i))
      break
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1
      while (j < n) {
        if (line[j] === "\\" && j + 1 < n) {
          j += 2
          continue
        }
        if (line[j] === ch) {
          j += 1
          break
        }
        j += 1
      }
      const rawStr = line.slice(i, j)
      let lookahead = j
      while (lookahead < n && line[lookahead] === " ") lookahead += 1
      const isObjectKey =
        (lang === "json" || lang === "yaml") && line[lookahead] === ":"
      push(isObjectKey ? "key" : "string", rawStr)
      i = j
      continue
    }

    if (lang === "html" && ch === "<") {
      let j = i + 1
      if (j < n && (line[j] === "/" || line[j] === "!")) j += 1
      while (j < n && /[a-zA-Z0-9:_-]/.test(line[j]!)) j += 1
      if (j > i + 1) {
        push("tag", line.slice(i, j))
        i = j
        continue
      }
    }

    if (/[0-9]/.test(ch) && (i === 0 || !/[a-zA-Z0-9_$]/.test(line[i - 1]!))) {
      let j = i + 1
      while (j < n && /[0-9._xXa-fA-F]/.test(line[j]!)) j += 1
      push("number", line.slice(i, j))
      i = j
      continue
    }

    if (/[a-zA-Z_$]/.test(ch)) {
      let j = i + 1
      while (j < n && /[a-zA-Z0-9_$-]/.test(line[j]!)) j += 1
      const word = line.slice(i, j)
      if (lang === "yaml" && line[j] === ":") {
        push("key", word)
      } else if (keywords?.has(word)) {
        push("keyword", word)
      } else {
        push("plain", word)
      }
      i = j
      continue
    }

    push("plain", ch)
    i += 1
  }

  return tokens
}

function isSafeHref(url: string): boolean {
  try {
    const parsed = new URL(url, "https://medical-spatial.local")
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

function CodeFenceBlock({
  lang,
  value,
}: {
  readonly lang?: string | null
  readonly value: string
}) {
  const [copied, setCopied] = React.useState(false)

  const highlightedLines = React.useMemo(() => {
    const lines = value.split("\n")
    if (lines.length > 400 || value.length > 32_000) return null
    return lines.map((line) => tokenizeCodeLine(line, lang))
  }, [lang, value])

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(value)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard unavailable in headless environments
    }
  }

  return (
    <div className="ms-md-code-block" data-testid="markdown-code-block">
      <div className="ms-md-code-banner">
        <span className="font-mono uppercase">{lang || "text"}</span>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label="复制代码块"
          className="h-5 gap-1 px-1.5 text-[11px]"
          onClick={() => void handleCopy()}
        >
          {copied ? (
            <>
              <CheckIcon className="size-3 text-emerald-600 dark:text-emerald-400" />
              <span>已复制</span>
            </>
          ) : (
            <>
              <CopyIcon className="size-3" />
              <span>复制</span>
            </>
          )}
        </Button>
      </div>
      <pre className="ms-md-code-pre">
        <code>
          {highlightedLines === null
            ? value
            : highlightedLines.map((tokens, lineIdx) => (
                <React.Fragment key={lineIdx}>
                  {tokens.map((tok, tokIdx) =>
                    tok.kind === "plain" ? (
                      <React.Fragment key={tokIdx}>{tok.text}</React.Fragment>
                    ) : (
                      <span className={`ms-tok-${tok.kind}`} key={tokIdx}>
                        {tok.text}
                      </span>
                    ),
                  )}
                  {lineIdx < highlightedLines.length - 1 ? "\n" : null}
                </React.Fragment>
              ))}
        </code>
      </pre>
    </div>
  )
}

function renderInlineMarkdown(text: string, keyPrefix: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let i = 0
  let tokenIdx = 0
  let plainBuf = ""

  const flushPlain = () => {
    if (plainBuf.length > 0) {
      out.push(
        <React.Fragment key={`${keyPrefix}-t-${tokenIdx++}`}>
          {plainBuf}
        </React.Fragment>,
      )
      plainBuf = ""
    }
  }

  while (i < text.length) {
    // Escaped punctuation
    if (text[i] === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|]/.test(text[i + 1]!)) {
      plainBuf += text[i + 1]
      i += 2
      continue
    }

    // Inline code (`...`)
    if (text[i] === "`") {
      const end = text.indexOf("`", i + 1)
      if (end > i + 1) {
        flushPlain()
        out.push(
          <code className="ms-md-inline-code" key={`${keyPrefix}-c-${tokenIdx++}`}>
            {text.slice(i + 1, end)}
          </code>,
        )
        i = end + 1
        continue
      }
    }

    // Link [label](url)
    if (text[i] === "[") {
      const closeBracket = text.indexOf("]", i + 1)
      if (closeBracket > i + 1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2)
        if (closeParen > closeBracket + 2) {
          const label = text.slice(i + 1, closeBracket)
          const url = text.slice(closeBracket + 2, closeParen).trim()
          flushPlain()
          if (isSafeHref(url)) {
            out.push(
              <a
                key={`${keyPrefix}-a-${tokenIdx++}`}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="ms-md-link"
              >
                {renderInlineMarkdown(label, `${keyPrefix}-la-${tokenIdx}`)}
              </a>,
            )
          } else {
            out.push(
              <React.Fragment key={`${keyPrefix}-ul-${tokenIdx++}`}>
                {renderInlineMarkdown(label, `${keyPrefix}-lu-${tokenIdx}`)}
              </React.Fragment>,
            )
          }
          i = closeParen + 1
          continue
        }
      }
    }

    // Bold (**text** or __text__)
    if (
      (text[i] === "*" && text[i + 1] === "*") ||
      (text[i] === "_" && text[i + 1] === "_")
    ) {
      const delim = text.slice(i, i + 2)
      const end = text.indexOf(delim, i + 2)
      if (end > i + 2) {
        flushPlain()
        const inner = text.slice(i + 2, end)
        out.push(
          <strong
            className="font-semibold text-foreground"
            key={`${keyPrefix}-b-${tokenIdx++}`}
          >
            {renderInlineMarkdown(inner, `${keyPrefix}-bi-${tokenIdx}`)}
          </strong>,
        )
        i = end + 2
        continue
      }
    }

    // Strikethrough (~~text~~)
    if (text[i] === "~" && text[i + 1] === "~") {
      const end = text.indexOf("~~", i + 2)
      if (end > i + 2) {
        flushPlain()
        const inner = text.slice(i + 2, end)
        out.push(
          <del
            className="text-muted-foreground line-through"
            key={`${keyPrefix}-d-${tokenIdx++}`}
          >
            {renderInlineMarkdown(inner, `${keyPrefix}-di-${tokenIdx}`)}
          </del>,
        )
        i = end + 2
        continue
      }
    }

    // Italic (*text*)
    if (text[i] === "*" && text[i + 1] !== "*" && text[i + 1] !== " ") {
      const end = text.indexOf("*", i + 1)
      if (end > i + 1 && text[end - 1] !== " ") {
        flushPlain()
        const inner = text.slice(i + 1, end)
        out.push(
          <em className="italic" key={`${keyPrefix}-em-${tokenIdx++}`}>
            {renderInlineMarkdown(inner, `${keyPrefix}-ei-${tokenIdx}`)}
          </em>,
        )
        i = end + 1
        continue
      }
    }

    plainBuf += text[i]
    i += 1
  }

  flushPlain()
  return out
}

type TableAlign = "left" | "center" | "right"

type MdBlock =
  | { readonly type: "heading"; readonly depth: 1 | 2 | 3 | 4; readonly text: string }
  | { readonly type: "code"; readonly lang: string; readonly value: string }
  | { readonly type: "hr" }
  | { readonly type: "blockquote"; readonly lines: readonly string[] }
  | {
      readonly type: "table"
      readonly headers: readonly string[]
      readonly alignments: readonly TableAlign[]
      readonly rows: readonly (readonly string[])[]
    }
  | {
      readonly type: "list"
      readonly ordered: boolean
      readonly items: readonly { readonly text: string; readonly checked: boolean | null }[]
    }
  | { readonly type: "paragraph"; readonly text: string }

function splitTableCells(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1)
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1)
  return trimmed.split("|").map((c) => c.trim())
}

function parseTableSeparator(line: string): TableAlign[] | null {
  if (!line.includes("|") || !line.includes("-")) return null
  const cells = splitTableCells(line)
  if (cells.length === 0) return null
  const aligns: TableAlign[] = []
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null
    if (cell.startsWith(":") && cell.endsWith(":")) aligns.push("center")
    else if (cell.endsWith(":")) aligns.push("right")
    else aligns.push("left")
  }
  return aligns
}

function parseMarkdownBlocks(source: string): MdBlock[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n")
  const blocks: MdBlock[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trim()

    if (trimmed.length === 0) {
      i += 1
      continue
    }

    // Fenced code block (gracefully supports streaming unclosed fences!)
    const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`]*)/.exec(trimmed)
    if (fenceMatch) {
      const fenceChars = fenceMatch[1]!
      const lang = fenceMatch[2] ?? ""
      const closeRe = new RegExp(`^${fenceChars[0]}{${fenceChars.length},}\\s*$`)
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !closeRe.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1 // consume closing fence
      blocks.push({ type: "code", lang, value: codeLines.join("\n") })
      continue
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({ type: "hr" })
      i += 1
      continue
    }

    // Heading (# .. ####)
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      const depth = Math.min(4, headingMatch[1]!.length) as 1 | 2 | 3 | 4
      blocks.push({
        type: "heading",
        depth,
        text: headingMatch[2]!.replace(/\s+#+$/, "").trim(),
      })
      i += 1
      continue
    }

    // GFM Table (header + separator row)
    if (line.includes("|") && i + 1 < lines.length) {
      const aligns = parseTableSeparator(lines[i + 1]!)
      if (aligns !== null) {
        const headers = splitTableCells(line)
        i += 2
        const rows: string[][] = []
        while (i < lines.length) {
          const rLine = lines[i]!
          if (!rLine.trim() || !rLine.includes("|")) break
          rows.push(splitTableCells(rLine))
          i += 1
        }
        blocks.push({ type: "table", headers, alignments: aligns, rows })
        continue
      }
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = []
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""))
        i += 1
      }
      blocks.push({ type: "blockquote", lines: quoteLines })
      continue
    }

    // Unordered / Task list
    const ulMatch = /^\s*[-*+]\s+(.+)$/.exec(line)
    if (ulMatch) {
      const items: Array<{ text: string; checked: boolean | null }> = []
      while (i < lines.length) {
        const m = /^\s*[-*+]\s+(.+)$/.exec(lines[i]!)
        if (!m) break
        const rawItem = m[1]!
        const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(rawItem)
        if (taskMatch) {
          items.push({
            checked: taskMatch[1]!.toLowerCase() === "x",
            text: taskMatch[2]!,
          })
        } else {
          items.push({ checked: null, text: rawItem })
        }
        i += 1
      }
      blocks.push({ type: "list", ordered: false, items })
      continue
    }

    // Ordered list
    const olMatch = /^\s*\d+[.)]\s+(.+)$/.exec(line)
    if (olMatch) {
      const items: Array<{ text: string; checked: boolean | null }> = []
      while (i < lines.length) {
        const m = /^\s*\d+[.)]\s+(.+)$/.exec(lines[i]!)
        if (!m) break
        items.push({ checked: null, text: m[1]! })
        i += 1
      }
      blocks.push({ type: "list", ordered: true, items })
      continue
    }

    // Paragraph (coalesce contiguous plain text lines)
    const paraLines: string[] = [line]
    i += 1
    while (i < lines.length) {
      const next = lines[i]!
      const nextTrim = next.trim()
      if (
        nextTrim.length === 0 ||
        /^(`{3,}|~{3,})/.test(nextTrim) ||
        /^#{1,6}\s+/.test(nextTrim) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(nextTrim) ||
        nextTrim.startsWith(">") ||
        /^\s*[-*+]\s+/.test(next) ||
        /^\s*\d+[.)]\s+/.test(next) ||
        (next.includes("|") &&
          i + 1 < lines.length &&
          parseTableSeparator(lines[i + 1]!) !== null)
      ) {
        break
      }
      paraLines.push(next)
      i += 1
    }
    blocks.push({ type: "paragraph", text: paraLines.join("\n") })
  }

  return blocks
}

function alignClass(align: TableAlign | undefined): string {
  if (align === "right") return "text-right tabular-nums"
  if (align === "center") return "text-center"
  return "text-left"
}

function renderBlocks(blocks: readonly MdBlock[], keyPrefix: string): React.ReactNode {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-${idx}`
    switch (block.type) {
      case "heading": {
        const inner = renderInlineMarkdown(block.text, key)
        if (block.depth === 1) return <h2 className="ms-md-h1" key={key}>{inner}</h2>
        if (block.depth === 2) return <h3 className="ms-md-h2" key={key}>{inner}</h3>
        return <h4 className="ms-md-h3" key={key}>{inner}</h4>
      }
      case "code":
        return <CodeFenceBlock key={key} lang={block.lang} value={block.value} />
      case "hr":
        return <hr className="ms-md-hr" key={key} />
      case "blockquote": {
        const innerBlocks = parseMarkdownBlocks(block.lines.join("\n"))
        return (
          <blockquote className="ms-md-blockquote" key={key}>
            {renderBlocks(innerBlocks, `${key}-bq`)}
          </blockquote>
        )
      }
      case "table":
        return (
          <div
            key={key}
            role="region"
            tabIndex={0}
            aria-label="Markdown 数据表"
            data-testid="markdown-gfm-table"
            className="ms-md-table-scroll"
          >
            <table className="ms-md-table">
              <thead>
                <tr>
                  {block.headers.map((h, ci) => (
                    <th
                      key={`${key}-th-${ci}`}
                      scope="col"
                      className={alignClass(block.alignments[ci])}
                    >
                      {renderInlineMarkdown(h, `${key}-th-${ci}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              {block.rows.length > 0 ? (
                <tbody>
                  {block.rows.map((row, ri) => (
                    <tr key={`${key}-tr-${ri}`}>
                      {block.headers.map((_, ci) => (
                        <td
                          key={`${key}-td-${ri}-${ci}`}
                          className={alignClass(block.alignments[ci])}
                        >
                          {renderInlineMarkdown(row[ci] ?? "", `${key}-td-${ri}-${ci}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              ) : null}
            </table>
          </div>
        )
      case "list": {
        const isTask = block.items.some((item) => item.checked !== null)
        const Tag = block.ordered ? "ol" : "ul"
        const cls = isTask
          ? "ms-md-task-list"
          : block.ordered
            ? "ms-md-list list-decimal"
            : "ms-md-list list-disc"
        return (
          <Tag className={cls} key={key}>
            {block.items.map((item, li) => (
              <li
                key={`${key}-li-${li}`}
                className={item.checked !== null ? "ms-md-task-item" : "ms-md-list-item"}
                data-checked={
                  item.checked !== null ? (item.checked ? "true" : "false") : undefined
                }
              >
                {item.checked !== null ? (
                  <span
                    role="img"
                    aria-label={item.checked ? "已完成" : "未完成"}
                    className="ms-md-task-check"
                  >
                    {item.checked ? (
                      <SquareCheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <SquareIcon className="size-3.5 text-muted-foreground" />
                    )}
                  </span>
                ) : null}
                <div className="min-w-0 flex-1">
                  {renderInlineMarkdown(item.text, `${key}-li-${li}`)}
                </div>
              </li>
            ))}
          </Tag>
        )
      }
      case "paragraph": {
        const subLines = block.text.split("\n")
        return (
          <p className="ms-md-p" key={key}>
            {subLines.map((ln, lIdx) => (
              <React.Fragment key={`${key}-pl-${lIdx}`}>
                {renderInlineMarkdown(ln, `${key}-pl-${lIdx}`)}
                {lIdx < subLines.length - 1 ? <br /> : null}
              </React.Fragment>
            ))}
          </p>
        )
      }
    }
  })
}

export function StudioMarkdownRenderer({
  content,
  streaming = false,
}: {
  readonly content: string
  readonly streaming?: boolean
}) {
  const blocks = React.useMemo(() => parseMarkdownBlocks(content), [content])
  return (
    <div
      className="ms-md-prose min-w-0 text-[12.5px]"
      data-streaming={streaming ? "true" : "false"}
      data-testid="studio-markdown-prose"
    >
      {renderBlocks(blocks, "md")}
      {streaming ? (
        <span
          aria-hidden="true"
          className="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-xs bg-brand-clay align-middle"
        />
      ) : null}
    </div>
  )
}
