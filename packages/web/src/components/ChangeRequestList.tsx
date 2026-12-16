import type { ChangeRequestSummary } from "../api.js";
import { byChangeOrder, CHANGE_PATH_LABELS, changeStatus } from "../changes.js";
import { Badge } from "./Badge.js";
import { Paged } from "./Pager.js";

function Row({ cr }: { cr: ChangeRequestSummary }) {
  const status = changeStatus(cr.status);
  return (
    <a className="list-row" href={`#/changes/${cr.number}`} data-testid={`change-row-${cr.code}`} style={{ color: "inherit", textDecoration: "none" }}>
      <span className="mono small muted">{cr.code}</span>
      <span>{cr.title}</span>
      <span className="small muted">{CHANGE_PATH_LABELS[cr.path]}</span>
      <Badge tone={status.tone} label={status.label} />
    </a>
  );
}

/** The project's change requests, open ones first. Discarded ones are folded: they are kept only to look back at. */
export function ChangeRequestList({ changes }: { changes: ChangeRequestSummary[] }) {
  if (changes.length === 0) return null;
  const sorted = [...changes].sort(byChangeOrder);
  const kept = sorted.filter((cr) => cr.status !== "discarded");
  const discarded = sorted.filter((cr) => cr.status === "discarded");
  return (
    <section className="card panel change-list" aria-label="Change requests">
      <strong>Change requests</strong>
      <Paged items={kept} pageSize={5} render={(cr) => <Row key={cr.id} cr={cr} />} />
      {discarded.length ? (
        <details>
          <summary className="small muted">Discarded ({discarded.length})</summary>
          {discarded.map((cr) => <Row key={cr.id} cr={cr} />)}
        </details>
      ) : null}
    </section>
  );
}
