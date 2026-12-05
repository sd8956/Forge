import { useEffect, useRef, useState } from "react";
import type { Project } from "../api.js";

/**
 * The sidebar's project switcher. A native select can't be styled once open, so this is a button and a listbox
 * (the ARIA listbox pattern): arrows move, Enter or a click picks, Escape or a click outside closes. With
 * `onNewProject`, a last "+ New project" option opens the form that defines a new project.
 */
export function ProjectPicker({
  projects,
  value,
  onChange,
  onNewProject,
}: {
  projects: Project[];
  value: string | null;
  onChange: (id: string) => void;
  onNewProject?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const current = projects.find((p) => p.id === value) ?? projects[0];
  // The options in order: the projects, then "+ New project" when it is offered.
  const count = projects.length + (onNewProject ? 1 : 0);
  const activeId = projects[active] ? `project-option-${projects[active].id}` : onNewProject && active === projects.length ? "project-option-new" : undefined;

  useEffect(() => {
    if (!open) return;
    setActive(Math.max(0, projects.findIndex((p) => p.id === current?.id)));
    list.current?.focus();
    const outside = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open, projects, current?.id]);

  const pick = (id: string) => {
    setOpen(false);
    if (id !== current?.id) onChange(id);
  };
  const pickActive = () => {
    if (projects[active]) pick(projects[active].id);
    else if (active === projects.length && onNewProject) {
      setOpen(false);
      onNewProject();
    }
  };

  return (
    <div className="project-picker" ref={root}>
      <button
        type="button"
        className="project-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="muted small">Project</span>
        <span className="project-name">
          {current?.name ?? "No project"}
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M6 9l6 6 6-6" />
          </svg>
        </span>
      </button>
      {open ? (
        <ul
          ref={list}
          className="project-options"
          role="listbox"
          aria-label="Projects"
          tabIndex={-1}
          aria-activedescendant={activeId}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") setActive((i) => Math.min(count - 1, i + 1));
            else if (e.key === "ArrowUp") setActive((i) => Math.max(0, i - 1));
            else if (e.key === "Enter") pickActive();
            else if (e.key === "Escape" || e.key === "Tab") setOpen(false);
            else return;
            e.preventDefault();
          }}
        >
          {projects.map((p, i) => (
            <li
              key={p.id}
              id={`project-option-${p.id}`}
              role="option"
              aria-label={p.name}
              aria-selected={p.id === current?.id}
              className={i === active ? "active" : ""}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(p.id)}
            >
              <span>{p.name}</span>
              <span className="mono small muted">{p.repoPath.split("/").slice(-2).join("/")}</span>
            </li>
          ))}
          {onNewProject ? (
            <li
              id="project-option-new"
              role="option"
              aria-label="+ New project"
              aria-selected={false}
              className={`project-new${active === projects.length ? " active" : ""}`}
              onMouseEnter={() => setActive(projects.length)}
              onClick={() => {
                setOpen(false);
                onNewProject();
              }}
            >
              <span>+ New project</span>
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
