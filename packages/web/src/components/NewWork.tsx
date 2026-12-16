import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { NewRequirement, NewTask } from "../api.js";
import { FilesDocument } from "./StageFlow.js";

/** What a change request adds, and only that: its new requirements and its new tasks. */

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** The new requirements, assumptions first: they are what the person has to check. */
export function NewRequirements({ requirements }: { requirements: NewRequirement[] }) {
  const assumptions = requirements.filter((r) => r.assumption !== null);
  const rest = requirements.filter((r) => r.assumption === null);
  return (
    <div className="panel markdown new-work" data-testid="new-requirements">
      <div>
        <strong>{count(requirements.length, "new requirement")}</strong>
        {assumptions.length ? (
          <div className="small muted">{assumptions.length} {assumptions.length === 1 ? "is an assumption" : "are assumptions"}: you did not ask for {assumptions.length === 1 ? "it" : "them"}, so check {assumptions.length === 1 ? "it" : "them"} first.</div>
        ) : (
          <div className="small muted">None of them is an assumption.</div>
        )}
      </div>
      {[...assumptions, ...rest].map((r) => (
        <article key={r.id} className={`new-item new-requirement${r.assumption === null ? "" : " assumption"}`} aria-label={r.id}>
          <h3><span className="mono">{r.id}</span>{r.title ? ` · ${r.title}` : ""}</h3>
          {r.assumption === null ? null : (
            <p className="assumption-reason"><span className="badge needs_attention">Assumption</span> {r.assumption}</p>
          )}
          {/* The assumption's reason is its Source line, already shown above. */}
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{r.assumption === null ? r.body : r.body.replace(/^Source:.*$/m, "")}</ReactMarkdown>
        </article>
      ))}
    </div>
  );
}

function Task({ task, fileUrl, fileVersions }: { task: NewTask } & Pick<NewTasksProps, "fileUrl" | "fileVersions">) {
  const [open, setOpen] = useState(false);
  return (
    <article className="new-item" aria-label={task.id}>
      <button type="button" className="new-task-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="disclosure" aria-hidden="true">›</span>
        <span className="new-task-title"><span className="mono">{task.id}</span> · {task.title}</span>
        <span className="chips">
          {task.size ? <span className="chip">Size {task.size}</span> : null}
          {task.covers.length ? <span className="chip">Covers {task.covers.join(", ")}</span> : null}
          <span className="chip">{task.dependsOn.length ? `Depends on ${task.dependsOn.join(", ")}` : "No dependencies"}</span>
        </span>
      </button>
      {open ? (
        <div className="new-task-file">
          <FilesDocument files={[`backlog/${task.id}.md`]} fileUrl={fileUrl} fileVersions={fileVersions} />
        </div>
      ) : null}
    </article>
  );
}

export interface NewTasksProps {
  tasks: NewTask[];
  /** Assumptions to point at from here, when this gate is also the one of the new requirements (Quick). */
  assumptions: number;
  onShowRequirements: () => void;
  fileUrl: (path: string) => string;
  fileVersions: Record<string, number>;
}

/** The new tasks with their size, what they cover and what they wait for; each opens its whole file. */
export function NewTasks({ tasks, assumptions, onShowRequirements, fileUrl, fileVersions }: NewTasksProps) {
  return (
    <div className="panel markdown new-work" data-testid="new-tasks">
      <div className="new-work-head">
        <div>
          <strong>{count(tasks.length, "new task")}</strong>
          <div className="small muted">Open one to read its whole file.</div>
        </div>
        {assumptions ? <button type="button" className="btn" onClick={onShowRequirements}>Check {count(assumptions, "assumption")}</button> : null}
      </div>
      {tasks.map((task) => (
        <Task key={task.id} task={task} fileUrl={fileUrl} fileVersions={fileVersions} />
      ))}
    </div>
  );
}
