import { type ReactNode, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { parse } from "yaml";

/** A JSON file longer than this opens folded below its first level. */
const LARGE_JSON = 50_000;

const isContainer = (value: unknown): value is object => typeof value === "object" && value !== null;
const entriesOf = (value: object): [string, unknown][] => Object.entries(value);

function Scalar({ value }: { value: unknown }) {
  const kind = value === null ? "null" : typeof value;
  return <span className={`json-${kind}`}>{JSON.stringify(value)}</span>;
}

/** One value of a JSON tree: a line, or a part that folds. `openLevels` is how many levels below this one start open. */
function JsonNode({ name, value, openLevels }: { name?: string; value: unknown; openLevels: number }) {
  const [open, setOpen] = useState(openLevels > 0);
  const label = name === undefined ? null : <span className="json-key">{name}</span>;
  if (!isContainer(value)) return <div className="json-line">{label}{label ? ": " : null}<Scalar value={value} /></div>;
  const list = Array.isArray(value);
  const entries = entriesOf(value);
  if (!entries.length) return <div className="json-line">{label}{label ? ": " : null}{list ? "[]" : "{}"}</div>;
  const unit = list ? "item" : "field";
  return (
    <div>
      <button type="button" className="json-fold" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label} <span className="muted">{entries.length} {unit}{entries.length === 1 ? "" : "s"}</span>
      </button>
      {open ? (
        <div className="json-children">
          {entries.map(([key, child]) => <JsonNode key={key} name={key} value={child} openLevels={openLevels - 1} />)}
        </div>
      ) : null}
    </div>
  );
}

function FieldValue({ value }: { value: unknown }) {
  if (!isContainer(value)) return <>{typeof value === "string" ? value : String(value)}</>;
  if (Array.isArray(value) && value.length && !value.some(isContainer)) {
    return <span className="chips">{value.map((item, i) => <span key={i} className="chip mono">{String(item)}</span>)}</span>;
  }
  const entries = entriesOf(value);
  if (!entries.length) return <span className="muted">None</span>;
  return <div className="json-tree">{entries.map(([key, child]) => <JsonNode key={key} name={key} value={child} openLevels={2} />)}</div>;
}

/** The front matter of a step's file: fields with names, or the block as it is when it is not valid YAML. */
function Fields({ source }: { source: string }) {
  let data: unknown;
  try {
    data = parse(source);
  } catch {
    data = null;
  }
  if (!isContainer(data) || Array.isArray(data)) return <pre className="fields">{source}</pre>;
  return (
    <dl className="fields" role="group" aria-label="Fields">
      {entriesOf(data).map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd><FieldValue value={value} /></dd>
        </div>
      ))}
    </dl>
  );
}

// Agent output: react-markdown never renders its HTML. Images are not loaded, because an address can carry data out, and
// only web links work: a relative one would leave the panel.
const COMPONENTS: Components = {
  img: ({ alt }) => <span className="muted">{alt}</span>,
  a: ({ href, children }) => (/^https?:\/\//.test(href ?? "") ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <>{children}</>),
};

function Markdown({ text }: { text: string }) {
  const [, front, body] = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(text) ?? [];
  return (
    <div className="file-view markdown">
      {front === undefined ? null : <Fields source={front} />}
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>{front === undefined ? text : (body ?? "")}</ReactMarkdown>
    </div>
  );
}

/** A file a step wrote, formatted by its extension: markdown, JSON as a tree, anything else as plain text. */
export function FileView({ path, text }: { path: string; text: string }): ReactNode {
  if (path.endsWith(".md")) return <Markdown text={text} />;
  if (path.endsWith(".json")) {
    try {
      const value: unknown = JSON.parse(text);
      return <div className="file-view json-tree"><JsonNode value={value} openLevels={text.length > LARGE_JSON ? 1 : Infinity} /></div>;
    } catch {
      // Not JSON after all: show it as it is.
    }
  }
  return <pre className="doc">{text}</pre>;
}
