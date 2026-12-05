import { useCallback, useEffect, useRef, useState } from "react";
import { api, type FolderListing } from "../api.js";

/**
 * Picks a folder on this machine for a new project. A browser cannot give real paths, so the backend lists the
 * folders (never files). The list is an ARIA listbox like the project picker: arrows move, Enter or a click opens a
 * folder, Backspace goes up, Escape closes. "Use this folder" selects the folder shown; "New folder" creates a
 * child of it and selects that.
 */
export function FolderBrowser({ start, onSelect, onClose }: { start: string | null; onSelect: (path: string) => void; onClose: () => void }) {
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [hidden, setHidden] = useState(false);
  const [active, setActive] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

  // Only the latest request may update the listing: a slow answer for an earlier folder is dropped.
  const latest = useRef(0);
  const open = useCallback((path: string | null, showHidden: boolean) => {
    setError(null);
    const request = ++latest.current;
    return api.folders(path, showHidden).then(
      (next) => {
        if (request !== latest.current) return;
        setListing(next);
        setActive(0);
      },
      (error: unknown) => {
        // A failure of an earlier folder must not cover the listing the person moved on to.
        if (request === latest.current) throw error;
      },
    );
  }, []);

  // The folder typed in the form if it can be listed, the person's home otherwise.
  useEffect(() => {
    void open(start, false).catch(() => open(null, false).catch((err: unknown) => setError(message(err))));
    // Only on mount: later the person moves around inside the browser.
  }, []);
  useEffect(() => {
    if (listing && newName === null) list.current?.focus();
  }, [listing, newName]);

  const go = (path: string | null) => void open(path, hidden).catch((err: unknown) => setError(message(err)));
  const entries = listing?.entries ?? [];
  const activeEntry = entries[active];

  const create = () => {
    if (!listing || !newName?.trim()) return;
    setBusy(true);
    setError(null);
    void api
      .createFolder(listing.path, newName.trim(), hidden)
      .then((entry) => onSelect(entry.path), (err: unknown) => setError(message(err)))
      .finally(() => setBusy(false));
  };

  return (
    <section className="folder-browser" aria-label="Folder browser">
      <div className="folder-browser-head">
        <button type="button" className="btn" aria-label="Parent folder" disabled={!listing?.parent} onClick={() => go(listing?.parent ?? null)}>
          ↑
        </button>
        <span className="mono small folder-browser-path" data-testid="folder-browser-path" title={listing?.path}>{listing?.path ?? "…"}</span>
        <label className="small">
          <input
            type="checkbox"
            checked={hidden}
            onChange={(e) => {
              setHidden(e.target.checked);
              if (listing) void open(listing.path, e.target.checked).catch((err: unknown) => setError(message(err)));
            }}
          />{" "}
          Show hidden folders
        </label>
      </div>
      <ul
        ref={list}
        className="folder-options"
        role="listbox"
        aria-label="Folders"
        tabIndex={0}
        aria-activedescendant={activeEntry ? `folder-option-${active}` : undefined}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") setActive((i) => Math.min(entries.length - 1, i + 1));
          else if (e.key === "ArrowUp") setActive((i) => Math.max(0, i - 1));
          else if (e.key === "Enter" && activeEntry) go(activeEntry.path);
          else if (e.key === "Backspace" && listing?.parent) go(listing.parent);
          else if (e.key === "Escape") onClose();
          else return;
          e.preventDefault();
        }}
      >
        {entries.map((entry, i) => (
          <li
            key={entry.path}
            id={`folder-option-${i}`}
            role="option"
            aria-label={entry.name}
            aria-selected={i === active}
            className={i === active ? "active" : ""}
            onMouseEnter={() => setActive(i)}
            onClick={() => go(entry.path)}
          >
            <span>{entry.name}</span>
            {entry.git ? <span className="badge queued">git</span> : null}
            {entry.defined ? <span className="badge done">defined</span> : null}
          </li>
        ))}
        {listing && entries.length === 0 ? <li className="muted small" aria-disabled="true">No folders here.</li> : null}
      </ul>
      {listing?.truncated ? <p className="muted small">Showing the first {entries.length} folders.</p> : null}
      {newName !== null ? (
        <div className="folder-browser-new">
          <label htmlFor="new-folder-name" className="sr-only">New folder name</label>
          <input
            id="new-folder-name"
            className="field mono"
            value={newName}
            autoFocus
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                create();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setNewName(null);
              }
            }}
            placeholder="new-app"
          />
          <button type="button" className="btn primary" disabled={busy || !newName.trim()} onClick={create}>Create</button>
          <button type="button" className="btn" onClick={() => setNewName(null)}>Cancel</button>
        </div>
      ) : null}
      {error ? <p role="alert" className="small" style={{ color: "var(--st-failed-fg)" }}>{error}</p> : null}
      <div className="folder-browser-actions">
        {newName === null ? <button type="button" className="btn" disabled={!listing} onClick={() => setNewName("")}>New folder</button> : null}
        <button type="button" className="btn" onClick={onClose}>Close</button>
        <button type="button" className="btn primary" disabled={!listing} onClick={() => listing && onSelect(listing.path)}>Use this folder</button>
      </div>
    </section>
  );
}
