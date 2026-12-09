/* Notes and tasks on radargrams, groups and the project (#587).
 *
 * One script for both pages that show notes. On the viewer it fills the
 * notes box beside the title (`#notes-box`); on the catalog it fills the
 * badges on cards and group headings (`[data-notes-badge]`) and opens a
 * dialog for a group's or the project's thread (`[data-notes-open]`).
 *
 * Everything starts hidden in the templates and stays hidden for someone
 * the server will not show notes to: whether they may read is the
 * project's setting, so the page asks rather than guessing, and a refusal
 * is the answer "not for you", not an error to report.
 *
 * Inside an IIFE: it shares the page with viewer.js, picker.js and
 * index.js, whose top-level names are taken. */
(function () {
  "use strict";

  /* While a thread is open and the tab is in front, how often it is read
   * again. Notes arrive at human speed, so this is about not missing a
   * reply in the next minute, not about being live. */
  const POLL_MS = 30000;
  const OPEN_KEY = "ridal-notes-open";

  // Fields rather than `dateStyle`/`timeStyle`, which refuse to be
  // combined with `timeZoneName`, and the zone is the point.
  const absolute = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function button(label, onClick, className) {
    const node = el("button", className || "notes-action", label);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  }

  /* Stored per browser, and allowed to fail: a private window may refuse. */
  function remember(key, value) {
    try {
      if (value == null || value === "") localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {
      /* Nothing to keep it in; the page works without it. */
    }
  }

  function recall(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  /* "3 min ago", with the date and time in the reader's own zone on hover.
   * Times are stored in UTC; each reader sees them in theirs. */
  function timeOf(iso) {
    const node = el("time", "notes-time");
    node.dateTime = iso;
    const when = new Date(iso);
    node.title = absolute.format(when);
    const seconds = (Date.now() - when.getTime()) / 1000;
    if (seconds < 60) node.textContent = "just now";
    else if (seconds < 3600) node.textContent = `${Math.floor(seconds / 60)} min ago`;
    else if (seconds < 86400) node.textContent = `${Math.floor(seconds / 3600)} h ago`;
    else if (seconds < 7 * 86400) node.textContent = `${Math.floor(seconds / 86400)} d ago`;
    else node.textContent = when.toLocaleDateString();
    return node;
  }

  const shortRevision = (revision) => (revision ? String(revision).slice(0, 8) : "");

  function snippet(text, length = 80) {
    const flat = String(text || "").replace(/\s+/g, " ").trim();
    return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat;
  }

  function threadUrl(key, ...rest) {
    return RIDAL.apiPath("notes", "threads", key, ...rest);
  }

  /* What a thread is called where it is not obvious from the page. */
  function threadLabel(key) {
    if (key === "project") return "Project";
    const [kind, id] = key.split(":");
    return kind === "group" ? `Group ${id}` : id;
  }

  function threadLink(key) {
    if (!key.startsWith("radargram:")) return null;
    return `${RIDAL.pagePath("view", key.slice("radargram:".length))}#notes`;
  }

  /* One event, as a sentence. `byId` finds the entry an event is about. */
  function eventText(entry, byId) {
    const who = entry.by || "Someone";
    const event = entry.event || {};
    const about = (id) => {
      const target = byId.get(id);
      if (!target) return "a task";
      return target.text ? `“${snippet(target.text, 50)}”` : "a deleted entry";
    };
    switch (event.type) {
      case "revised":
        if (event.how === "added") return `${who} added the radargram (revision ${shortRevision(event.to)})`;
        if (event.how === "discovered") {
          return `A new revision appeared outside Ridal's server, such as from the command line (${shortRevision(event.to)})`;
        }
        return `${who} reprocessed the radargram (${shortRevision(event.from)} → ${shortRevision(event.to)})`;
      case "renamed":
        return `${who} changed its id from ${event.from}`;
      case "removed":
        return `${who} removed the radargram`;
      case "restored":
        return `${who} restored these notes from the archive`;
      case "resolved":
        return `${who} resolved ${about(event.entry)}`;
      case "reopened":
        return `${who} reopened ${about(event.entry)}`;
      case "converted":
        return `${who} made ${about(event.entry)} a ${event.to}`;
      default:
        return `${who} changed something`;
    }
  }

  /* A run of reprocessings with nothing said between them, in one line:
   * "Erik reprocessed 4 times · latest 14:32 → 1a2b3c4d", expandable. */
  function revisionRun(run, byId) {
    const people = [...new Set(run.map((entry) => entry.by || "Someone"))];
    const last = run[run.length - 1];
    const box = el("details", "notes-event notes-run");
    const summary = el("summary");
    const names = people.length > 2 ? `${people.slice(0, 2).join(", ")} and others` : people.join(" and ");
    summary.append(
      `${names} reprocessed ${run.length} times · latest `,
      timeOf(last.at),
      ` → ${shortRevision(last.event.to)}`,
    );
    box.append(summary);
    const list = el("ul");
    for (const entry of run) {
      const item = el("li");
      item.append(timeOf(entry.at), " ", eventText(entry, byId));
      list.append(item);
    }
    box.append(list);
    return box;
  }

  /* The revision the radargram is on now, as the thread last recorded it. */
  function currentRevision(entries) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const event = entries[i].event;
      if (event && event.type === "revised") return event.to;
    }
    return null;
  }

  /* One thread, drawn into `host`: its entries and a composer.
   *
   * `options.readOnly` draws an archived thread with no composer and no
   * actions. `options.onChange` is told after every change, so a catalog
   * badge or the viewer's one-line glance can follow. */
  function Thread(host, key, options = {}) {
    let data = null;
    let onlyOpen = false;
    let replyTo = null;
    let editing = null;
    const draftKey = `ridal-notes-draft:${RIDAL.apiBase}:${key}`;

    const list = el("div", "notes-list");
    const filterRow = el("label", "notes-filter checkbox");
    const filter = el("input");
    filter.type = "checkbox";
    filter.addEventListener("change", () => {
      onlyOpen = filter.checked;
      render();
    });
    filterRow.append(filter, " Open tasks only");
    const problem = el("p", "warning notes-problem");
    problem.hidden = true;
    problem.setAttribute("role", "status");

    const composer = el("form", "notes-composer");
    const replyLine = el("p", "hint notes-reply-to");
    replyLine.hidden = true;
    const blindLine = el(
      "p",
      "hint notes-blind",
      "Only the people who read notes here will see this, and you will not see their replies. Use it to flag something they can fix.",
    );
    blindLine.hidden = true;
    const text = el("textarea", "notes-text");
    text.rows = 3;
    text.placeholder = "Write a note… Markdown works. Ctrl+Enter posts it.";
    text.value = recall(draftKey) || "";
    text.addEventListener("input", () => remember(draftKey, text.value));
    const asTaskRow = el("label", "checkbox notes-as-task");
    const asTask = el("input");
    asTask.type = "checkbox";
    asTaskRow.append(asTask, " As a task");
    const post = el("button", null, "Post");
    post.type = "submit";
    const status = el("span", "pick-status");
    const row = el("div", "notes-composer-row");
    row.append(asTaskRow, post, status);
    composer.append(replyLine, blindLine, text, row);
    composer.addEventListener("submit", (event) => {
      event.preventDefault();
      send();
    });

    // Typing here must not reach the page's shortcuts: picker.js takes
    // Ctrl+Z, Ctrl+S and Escape at the document, and a note is not a pick.
    host.addEventListener("keydown", (event) => {
      if (event.target.matches && event.target.matches("textarea")) {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          if (event.target === text) send();
          else event.target.form?.requestSubmit();
        } else if (event.key === "Escape" && editing != null) {
          editing = null;
          render();
        }
      }
      event.stopPropagation();
    });

    host.replaceChildren(problem, filterRow, list);
    if (!options.readOnly) host.append(composer);

    function showProblem(message) {
      problem.textContent = message;
      problem.hidden = !message;
    }

    async function load() {
      try {
        data = options.load ? await options.load() : await RIDAL.fetchJson(threadUrl(key));
        showProblem("");
      } catch (error) {
        showProblem(`Could not load the notes: ${error.message}`);
        return null;
      }
      render();
      return data;
    }

    /* Mark everything shown as read. Not for an archived thread. */
    async function markSeen() {
      if (!data || options.readOnly) return;
      const last = data.entries.length ? data.entries[data.entries.length - 1].id : 0;
      if (last <= data.seen) return;
      try {
        await RIDAL.fetchJson(threadUrl(key, "seen"), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ entry: last }),
        });
        data.seen = last;
        if (options.onChange) options.onChange(data);
      } catch {
        /* Only the unread marker depends on it; try again next time. */
      }
    }

    async function act(url, method, body) {
      try {
        await RIDAL.fetchJson(url, {
          method,
          headers: body ? { "Content-Type": "application/json" } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
        showProblem("");
      } catch (error) {
        showProblem(error.message);
        return false;
      }
      await load();
      if (options.onChange) options.onChange(data);
      return true;
    }

    async function send() {
      const value = text.value.trim();
      if (!value || !data) return;
      post.disabled = true;
      status.textContent = "Posting…";
      const body = { text: value, kind: asTask.checked && replyTo == null ? "task" : "note" };
      if (replyTo != null) body.reply_to = replyTo;
      const posted = await act(threadUrl(key), "POST", body);
      post.disabled = false;
      status.textContent = "";
      if (posted) {
        text.value = "";
        remember(draftKey, "");
        asTask.checked = false;
        replyTo = null;
        render();
        await markSeen();
      }
    }

    function entryUrl(entry, ...rest) {
      return threadUrl(key, "entries", String(entry.id), ...rest);
    }

    function actionsFor(entry) {
      const may = data.may;
      const mine = entry.by === data.you;
      const box = el("div", "notes-actions");
      if (options.readOnly || entry.deleted) return box;
      const topLevel = entry.reply_to == null;
      if (topLevel && may.post) {
        box.append(
          button("Reply", () => {
            replyTo = entry.id;
            render();
            text.focus();
          }),
        );
      }
      if (mine && (may.post || may.blind)) {
        box.append(
          button("Edit", () => {
            editing = entry.id;
            render();
          }),
        );
      }
      if (entry.kind === "task" && !entry.resolved && may.resolve) {
        box.append(button("Resolve", () => act(entryUrl(entry, "resolve"), "POST")));
      }
      if (entry.kind === "task" && entry.resolved && (may.resolve || mine)) {
        box.append(button("Reopen", () => act(entryUrl(entry, "reopen"), "POST")));
      }
      if (topLevel && (mine || may.moderate)) {
        const to = entry.kind === "task" ? "note" : "task";
        box.append(
          button(`Make it a ${to}`, () => act(entryUrl(entry, "convert"), "POST", { kind: to })),
        );
      }
      if (mine || may.moderate) {
        box.append(
          button("Delete", () => {
            if (window.confirm("Delete this entry? A line saying you deleted it stays.")) {
              act(entryUrl(entry), "DELETE");
            }
          }),
        );
      }
      return box;
    }

    function editorFor(entry) {
      const form = el("form", "notes-edit");
      const area = el("textarea", "notes-text");
      area.rows = 3;
      area.value = entry.text;
      const save = el("button", null, "Save");
      save.type = "submit";
      form.append(
        area,
        save,
        button("Cancel", () => {
          editing = null;
          render();
        }),
      );
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        if (await act(entryUrl(entry), "PATCH", { text: area.value })) {
          editing = null;
          render();
        }
      });
      queueMicrotask(() => area.focus());
      return form;
    }

    function noteNode(entry, current, byId) {
      const classes = ["note"];
      if (entry.kind === "task") classes.push("note-task");
      if (entry.resolved) classes.push("note-resolved");
      const isNew = !options.readOnly && entry.id > data.seen && entry.by !== data.you;
      if (isNew) classes.push("note-new");
      const node = el("article", classes.join(" "));
      node.id = `note-${entry.id}`;

      const head = el("div", "note-head");
      head.append(el("strong", null, entry.by || "Someone"), " ", timeOf(entry.at));
      if (entry.kind === "task") {
        head.append(
          " ",
          el(
            "span",
            entry.resolved ? "note-tag note-tag-done" : "note-tag note-tag-open",
            entry.resolved ? `Resolved by ${entry.resolved.by}` : "Open task",
          ),
        );
      }
      if (isNew) head.append(" ", el("span", "note-tag note-tag-new", "New"));
      if (entry.blind) {
        const tag = el("span", "note-tag", "Flagged");
        tag.title = "Posted by someone who does not read the notes here. They do not see replies.";
        head.append(" ", tag);
      }
      if (entry.edited_at) {
        const tag = el("span", "note-tag note-tag-quiet", "edited");
        tag.title = absolute.format(new Date(entry.edited_at));
        head.append(" ", tag);
      }
      if (current && entry.revision && entry.revision !== current && !entry.deleted) {
        const tag = el("span", "note-tag note-tag-quiet", "earlier revision");
        tag.title = `Written on revision ${shortRevision(entry.revision)}; the radargram has been reprocessed since.`;
        head.append(" ", tag);
      }
      node.append(head);

      if (entry.deleted) {
        node.append(el("p", "note-deleted", `Deleted by ${entry.deleted.by}`));
      } else if (editing === entry.id) {
        node.append(editorFor(entry));
      } else {
        const body = el("div", "note-body");
        // Rendered by the server from Markdown with raw HTML escaped and
        // unsafe link targets removed, as the project description is.
        body.innerHTML = entry.html;
        node.append(body);
      }
      node.append(actionsFor(entry));
      return node;
    }

    function render() {
      if (!data) return;
      const entries = data.entries;
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      const replies = new Map();
      for (const entry of entries) {
        if (entry.reply_to == null) continue;
        if (!replies.has(entry.reply_to)) replies.set(entry.reply_to, []);
        replies.get(entry.reply_to).push(entry);
      }
      const current = currentRevision(entries);
      const topLevel = entries.filter((entry) => entry.reply_to == null);
      const hasTasks = topLevel.some((entry) => entry.kind === "task");
      filterRow.hidden = !hasTasks;

      list.replaceChildren();
      let run = [];
      const flush = () => {
        if (run.length === 1) {
          const line = el("p", "notes-event");
          line.append(timeOf(run[0].at), " ", eventText(run[0], byId));
          list.append(line);
        } else if (run.length > 1) {
          list.append(revisionRun(run, byId));
        }
        run = [];
      };
      for (const entry of topLevel) {
        if (onlyOpen && !(entry.kind === "task" && !entry.resolved && !entry.deleted)) continue;
        if (entry.kind === "event") {
          if (entry.event && entry.event.type === "revised" && entry.event.how !== "added") {
            run.push(entry);
            continue;
          }
          flush();
          const line = el("p", "notes-event");
          line.append(timeOf(entry.at), " ", eventText(entry, byId));
          list.append(line);
          continue;
        }
        flush();
        const node = noteNode(entry, current, byId);
        const under = replies.get(entry.id) || [];
        if (under.length) {
          const box = el("div", "note-replies");
          for (const reply of under) box.append(noteNode(reply, current, byId));
          node.append(box);
        }
        list.append(node);
      }
      flush();
      if (!list.childElementCount) {
        list.append(
          el(
            "p",
            "empty",
            onlyOpen ? "No open tasks." : data.may.read ? "Nothing here yet." : "You have not flagged anything here.",
          ),
        );
      }

      // The composer says what posting here will do.
      const may = data.may;
      composer.hidden = options.readOnly || !(may.post || may.blind);
      blindLine.hidden = !may.blind;
      asTaskRow.hidden = replyTo != null;
      if (replyTo != null && byId.has(replyTo)) {
        const target = byId.get(replyTo);
        replyLine.replaceChildren(
          `Replying to ${target.by}: “${snippet(target.text, 60)}” `,
          button("Cancel", () => {
            replyTo = null;
            render();
          }),
        );
        replyLine.hidden = false;
      } else {
        replyTo = null;
        replyLine.hidden = true;
      }
    }

    return { load, markSeen, get data() { return data; } };
  }

  /* The one-line view of a thread: counts and the latest thing said. */
  function glance(data) {
    const said = data.entries.filter((entry) => entry.kind !== "event" && !entry.deleted);
    const open = said.filter((entry) => entry.kind === "task" && !entry.resolved && entry.reply_to == null);
    const unread = said.some((entry) => entry.id > data.seen && entry.by !== data.you);
    const parts = [];
    if (!said.length) parts.push(data.may.read ? "No notes yet" : "Nothing flagged");
    else parts.push(`${said.length} ${said.length === 1 ? "note" : "notes"}`);
    if (open.length) parts.push(`${open.length} open ${open.length === 1 ? "task" : "tasks"}`);
    const box = el("span");
    box.append(parts.join(" · "));
    if (unread) box.append(" ", el("span", "note-tag note-tag-new", "New"));
    const latest = said[said.length - 1];
    if (latest) box.append(el("span", "notes-latest", ` — ${latest.by}: ${snippet(latest.text, 60)}`));
    return box;
  }

  /* The viewer's box, beside the title. */
  async function mountBox(box) {
    const key = box.dataset.notesThread;
    const toggle = el("button", "notes-toggle", "Notes");
    toggle.type = "button";
    toggle.setAttribute("aria-expanded", "false");
    const line = el("span", "notes-glance");
    const bar = el("div", "notes-bar");
    bar.append(toggle, line);
    const body = el("div", "notes-body");
    body.hidden = true;
    box.replaceChildren(bar, body);

    let first;
    try {
      first = await RIDAL.fetchJson(threadUrl(key));
    } catch (error) {
      // Refused: this person does not see notes here, which is a setting,
      // not a fault.
      if (error.status === 401 || error.status === 403 || error.status === 409) return;
      throw error;
    }
    if (!first.may.read && !first.may.blind) return;
    toggle.textContent = first.may.read ? "Notes" : "Flag a problem";

    const thread = Thread(body, key, {
      onChange: (data) => line.replaceChildren(glance(data)),
    });
    line.replaceChildren(glance(first));
    box.hidden = false;

    let timer = null;
    async function refresh() {
      const data = await thread.load();
      if (data) {
        line.replaceChildren(glance(data));
        await thread.markSeen();
      }
    }
    async function setOpen(open) {
      body.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      box.classList.toggle("notes-box-open", open);
      remember(OPEN_KEY, open ? "1" : "");
      clearInterval(timer);
      timer = null;
      if (!open) return;
      await refresh();
      timer = setInterval(() => {
        if (!document.hidden) refresh();
      }, POLL_MS);
    }
    toggle.addEventListener("click", () => setOpen(body.hidden));
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && !body.hidden) refresh();
    });
    if (window.location.hash === "#notes" || recall(OPEN_KEY) === "1") {
      await setOpen(true);
      if (window.location.hash === "#notes") box.scrollIntoView({ block: "nearest" });
    }
  }

  /* -- The catalog -------------------------------------------------------- */

  let dialog = null;

  /* The badge for one thread: open tasks if any, else how many notes, and
   * a dot when someone else said something since you last looked. */
  function fillBadge(node, summary) {
    if (!summary || (!summary.notes && !summary.open_tasks)) {
      node.hidden = true;
      return;
    }
    node.replaceChildren();
    const words = summary.open_tasks
      ? `${summary.open_tasks} open`
      : `${summary.notes} ${summary.notes === 1 ? "note" : "notes"}`;
    node.append(words);
    node.classList.toggle("notes-badge-unread", summary.unread);
    node.classList.toggle("notes-badge-tasks", summary.open_tasks > 0);
    node.title = [
      `${summary.notes} ${summary.notes === 1 ? "note" : "notes"}`,
      `${summary.open_tasks} open ${summary.open_tasks === 1 ? "task" : "tasks"}`,
      summary.unread ? "something new since you last looked" : null,
      summary.orphaned ? "about something no longer in the catalog" : null,
    ]
      .filter(Boolean)
      .join(", ");
    node.hidden = false;
  }

  async function refreshCatalog() {
    let summary;
    try {
      summary = await RIDAL.fetchJson(RIDAL.apiPath("notes", "summary"));
    } catch (error) {
      if (error.status === 401 || error.status === 403 || error.status === 409) return null;
      throw error;
    }
    const byThread = new Map(summary.threads.map((thread) => [thread.thread, thread]));
    for (const node of document.querySelectorAll("[data-notes-badge]")) {
      fillBadge(node, byThread.get(node.dataset.notesBadge));
    }
    // Group and project threads are for the people who read notes: a blind
    // post goes to a radargram.
    for (const node of document.querySelectorAll("[data-notes-open]")) {
      node.hidden = !summary.may.read;
    }
    return summary;
  }

  function recentList(entries) {
    const box = el("ol", "notes-recent");
    if (!entries.length) box.append(el("li", "empty", "Nothing yet."));
    const byThread = new Map();
    for (const { thread, entry } of entries) {
      if (!byThread.has(thread)) byThread.set(thread, new Map());
      byThread.get(thread).set(entry.id, entry);
    }
    for (const { thread, entry } of entries) {
      const item = el("li");
      const href = threadLink(thread);
      const where = href ? el("a", "notes-recent-thread", threadLabel(thread)) : el("span", "notes-recent-thread", threadLabel(thread));
      if (href) where.href = href;
      item.append(timeOf(entry.at), " ", where, " ");
      if (entry.kind === "event") {
        item.append(el("span", "notes-event-inline", eventText(entry, byThread.get(thread))));
      } else if (entry.deleted) {
        item.append(el("span", "note-deleted", `Deleted by ${entry.deleted.by}`));
      } else {
        item.append(el("strong", null, entry.by), `: ${snippet(entry.text, 120)}`);
        if (entry.kind === "task") {
          item.append(" ", el("span", entry.resolved ? "note-tag note-tag-done" : "note-tag note-tag-open", entry.resolved ? "resolved" : "open task"));
        }
      }
      box.append(item);
    }
    return box;
  }

  function archiveTable(archived, onView, onRestore) {
    if (!archived.length) return el("p", "empty", "No removed radargram has notes in the archive.");
    const rows = archived.map((item) => {
      const row = el("tr");
      const removal = item.removal.replace(/T(\d\d)-(\d\d)-(\d\d)/, "T$1:$2:$3");
      const when = el("td");
      when.append(Number.isNaN(Date.parse(removal)) ? item.removal : timeOf(removal));
      const actions = el("td");
      actions.append(button("View", () => onView(item)), " ", button("Restore", () => onRestore(item)));
      row.append(el("td", null, item.radargram_id), when, el("td", null, String(item.notes)), el("td", null, String(item.open_tasks)), actions);
      return row;
    });
    const head = el("thead");
    const headRow = el("tr");
    for (const name of ["Radargram", "Removed", "Notes", "Open tasks", ""]) headRow.append(el("th", null, name));
    head.append(headRow);
    const body = el("tbody");
    body.append(...rows);
    return RIDAL.scrollingTable("notes-archive", head, body);
  }

  /* The dialog for a group's or the project's notes. The project's also
   * has the recent activity of every thread and, for an administrator, the
   * archive of removed radargrams' notes. */
  function openDialog(key, title, summary) {
    if (!dialog) {
      dialog = el("dialog", "notes-dialog");
      dialog.addEventListener("close", () => refreshCatalog());
      // As in the box: typing must not reach the page's shortcuts. Escape
      // still closes the dialog: that is the browser's default action, which
      // stopping propagation leaves alone.
      dialog.addEventListener("keydown", (event) => event.stopPropagation());
      document.body.append(dialog);
    }
    const heading = el("h2", null, title);
    const tabs = el("div", "notes-tabs");
    const panel = el("div", "notes-panel");
    const close = button("Close", () => dialog.close(), "notes-close");
    dialog.replaceChildren(heading, tabs, panel, close);

    const show = (name, draw) => {
      for (const tab of tabs.children) tab.setAttribute("aria-pressed", String(tab.dataset.tab === name));
      panel.replaceChildren();
      draw(panel);
    };
    const tab = (name, label, draw) => {
      const node = button(label, () => show(name, draw), "notes-tab");
      node.dataset.tab = name;
      tabs.append(node);
    };
    const drawThread = async (host) => {
      const thread = Thread(host, key);
      await thread.load();
      await thread.markSeen();
    };
    tab("thread", key === "project" ? "Project notes" : "Notes", drawThread);
    if (key === "project") {
      tab("recent", "Recent", async (host) => {
        host.append(el("p", "hint", "The latest in every thread you can read, newest first. Radargram threads open in the viewer."));
        try {
          const recent = await RIDAL.fetchJson(`${RIDAL.apiPath("notes", "recent")}?limit=100`);
          host.append(recentList(recent.entries));
        } catch (error) {
          host.append(el("p", "warning", `Could not load recent notes: ${error.message}`));
        }
      });
      if (summary && summary.may.moderate) {
        const drawArchive = async (host) => {
          host.replaceChildren(
            el("p", "hint", "Notes of radargrams that were removed. Restore them once the radargram is back; they go before anything written there since."),
          );
          const problem = el("p", "warning");
          problem.hidden = true;
          host.append(problem);
          let archive;
          try {
            archive = await RIDAL.fetchJson(RIDAL.apiPath("notes", "archive"));
          } catch (error) {
            problem.textContent = `Could not load the archive: ${error.message}`;
            problem.hidden = false;
            return;
          }
          const preview = el("div", "notes-archive-preview");
          host.append(
            archiveTable(
              archive.archived,
              async (item) => {
                preview.replaceChildren(el("h3", null, `${item.radargram_id}, as it was removed`));
                const body = el("div");
                preview.append(body);
                const thread = Thread(body, `radargram:${item.radargram_id}`, {
                  readOnly: true,
                  load: async () => {
                    const archived = await RIDAL.fetchJson(RIDAL.apiPath("notes", "archive", item.radargram_id, item.removal));
                    return { entries: archived.entries, seen: 0, you: null, may: { read: true } };
                  },
                });
                await thread.load();
              },
              async (item) => {
                try {
                  await RIDAL.fetchJson(RIDAL.apiPath("notes", "archive", item.radargram_id, item.removal, "restore"), { method: "POST" });
                } catch (error) {
                  problem.textContent = error.message;
                  problem.hidden = false;
                  return;
                }
                await drawArchive(host);
              },
            ),
            preview,
          );
        };
        tab("archive", "Archived", drawArchive);
      }
    }
    if (tabs.children.length < 2) tabs.hidden = true;
    show("thread", drawThread);
    dialog.showModal();
  }

  async function mountCatalog() {
    const summary = await refreshCatalog();
    if (!summary) return;
    for (const node of document.querySelectorAll("[data-notes-open]")) {
      node.addEventListener("click", async () => {
        const key = node.dataset.notesOpen;
        const title = node.dataset.notesTitle ? `Notes on ${node.dataset.notesTitle}` : "Project notes";
        openDialog(key, title, await refreshCatalog());
      });
    }
  }

  const box = document.getElementById("notes-box");
  if (box) mountBox(box).catch((error) => console.error(error));
  if (document.querySelector("[data-notes-badge], [data-notes-open]")) {
    mountCatalog().catch((error) => console.error(error));
  }
})();
