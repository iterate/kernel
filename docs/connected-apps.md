# Connected apps

An app lends a callable object to a mind with `provide()`. For example, a
provider registered as `itx.desk` can expose `await itx.desk.status()`. A
listed app also has a context at `/gadgets/live/desk`. The context holds
facts about the app. Call the object at its `itx` address.

## How the pieces fit

A **context** holds durable facts. An **object** answers live calls. A
**program** takes objects as arguments and can return them. A **host** runs
the program and supplies the capabilities available in that environment.

Trust programs installed in the mind. The host supplies the operations
available on this document. Bundled, named and agent-run programs use the
same callbacks. There is no second policy based on who launched a tool or
what the program is called. The launcher is a useful fact for the history.
The member session, browser origin, WebKit sandbox and local device settings
still determine what the host can actually offer.

Two web tabs and a Chrome profile can be three independent registrations.
Each can expose many objects. A phone can offer its open documents and its
hardware services through one connection. A hardware grant can end while a
document remains open. The catalogue only describes what to look up.

Keep short-lived work in RPC. For example, a selection tool can install a
handler in a document, hold a DOM node in a closure and return a callable
that reads the node. When the person submits a comment, append the comment
and its anchor to the owning context. Clean up the UI and handler when
the program stops. A selection by itself needs no event.

## Find and call an app

From a script with access to the mind, list the root catalogue and inspect
the advertised interface before using it. This example looks for one
known address on the first page.

```js
const root = itx.cd("/");
const rows = await root.contexts.list({ under: "/gadgets/live", after: "", limit: 1000 });
const desk = rows.find(row => row.metadata?.gadget?.address === "itx.desk");
if (desk?.metadata.gadget.online) {
  console.log(await root.desk.describe());
}
```

For a larger catalogue, continue with the last row's `path` as `after`.
An online entry is a discovery hint. A call can still fail if the app
disconnected, the caller lacks permission or the device withdrew access.
After a failure, resolve the current object again. Check whether an operation
took effect before repeating it.

A method can return a live Cap’n Web reference, such as a socket or a
document. Use the methods on that reference and release it when finished.
Follow the app's lifetime rules. For example, call `socket.stop()` in
`finally`, and reacquire a document after navigation. Keep references,
callbacks and streams in the RPC session. Store only serializable facts
such as the app address and view ID in history.

## Work with the person in the right document

A direct member message can carry `fromApp.address` and `fromApp.viewId`.
A retry retains the original pair. A submitted comment names the document
where it was made. These are hints about the request. If the person names a
different target, follow that choice. Ask when the target is ambiguous.

Use `using views = await app.views()` and match the exact document `id`.
Keep the result in scope while using a document. Disposing it releases
references for the other entries too. Web and iOS return `OpenView` rows
(`id`, `context`, optional `view`, `viewOffset` or `url`, `visible`,
`selected`, `document`), where web includes signed-in named views and chat
inline HTML views from `view/set` events alongside connected websites.
`viewOffset` is the source event offset in `context` (absent on website
URLs), while `id` identifies that open copy and changes on reload or
replacement. Identical `context` and `viewOffset` can be open twice, so
prefer exact `id`, verify `context` and `viewOffset` (or `view` / `url`)
and avoid acting on ambiguity. Chrome rows instead carry `{id, tabId, url?,
active, document}` with no `context` or `viewOffset`. Guest views, plain
SDK-free frames and `resolveHtml` installed screens stay private.
Reacquire after navigation. A web tab can reuse its app address on reload
through session storage. Chrome’s numeric `tabId` persists across visits.
Neither identifies the replacement document.

## Run a program

Use the same document interface on web, iOS and Chrome. Given the verified
entry’s `document` as `doc`, run `await doc.run("read")` or
`await doc.run("screenshot")` to inspect it. `await doc.run("driver")`
returns a live page driver. `await doc.run("tools")` lists available IDs
such as `grid`, `pen` and `pick`. Start a listed tool with
`await doc.run("grid")` and remove it with `await doc.stop("grid")`.

The document owns the running tools. On a public site, for example, the person
can turn on Grid in the dock and an agent can turn it off in that same document.
Check `active` before changing something the person may already be using.
A second tap cancels a pending launch too.

```js
using readHeading = await doc.run({
  source: `export default (root, env, selector) => {
    const heading = root.querySelector(selector)
    return () => heading?.textContent
  }`
}, "h1")
return await readHeading()
```

A view is HTML. A program is a function `(root, env, ...args)` running on its
root, where the caller supplies capabilities and chooses lifetime. Every path
supplies plain `env.signal`, `env.onCleanup(fn)` and `env.onDone()`, plus
`await env.page()` on documents. Anonymous `doc.run({source}, ...args)` runs
once and cleans up at return even when `signal` or `onCleanup` is used.
Temporary persistent programs use `{id: "agent:name", source, capturesInput?}`
(nonblank name after `agent:`). Named installed programs (`events.iterate.com/program/set`
and `events.iterate.com/program/cleared`) and interactive built-ins (`pick`,
`pen`, `grid`, `comment`) persist until `doc.stop(id)`, `env.onDone()`,
replacement or disconnect, while `read`, `screenshot`, `driver` and `tools` are
one-shots.

`doc.run` returns the exact Cap’n Web value, including `undefined`, a function
or another live reference. Returned values belong to the agent who called
`doc.run`, staying usable after return or `doc.stop(id)` until disposed or
the visit ends (while HTML scripts and the Tools menu own disposable results
through `ownResult()` and dispose them with the attachment). RPC arguments
are borrowed for one call. Take `callback.dup()` to keep one past return and
return a duplicate when keeping the original stub. A site’s Content Security
Policy can block module imports, and an ordinary cross-origin iframe offers
no document access.

For HTML views (`events.iterate.com/view/set`), `<script type="iterate/program">`,
`viewGrantEvents` authorization, program-scoped `env.watch`, `resolveHtml` and
installed-program rules, see `stdlib/using-views`. In an owned context,
`await env.origin()` supplies `{surface, fromApp?}` for anchored feedback
(`await env.append({type, payload})` followed by `await env.submitted?.()`).
A Gadgets provider can supply `panel()` returning `{source, device}` (or local
`start` with a live device). Gadgets calls `(root, env, device)` with
`env.openContext`, and keeps the device available during synchronous cleanup.

## Add a program

Choose the root and pass the objects the program needs. Put its behavior
in the program. For example, Pen uses the pane’s `env.beginDrawing()` when
available and draws on a canvas otherwise. Any installed program on that
pane can ask for the same drawing object, wait for `finished()`, call
`stop()` and release it. The iOS host only implements the native operation.

Use `events.iterate.com/program/set` and `events.iterate.com/program/cleared`
for an installed program. The bundled JS modules export their own declarations
alongside their implementations. The runner takes the catalogue as input. It
handles activation, replacement and cleanup without checking a tool’s name.
Chrome builds its panel buttons from the same declarations it runs. Local review
programs receive a draft sink. Connecting a tab to a mind gives it the document
API, independently of the local review panel.

An attached host offers its environment once per document visit. It sends
the declarations and revisions of installed programs to the document. The
document requests the chosen revision when it runs. Editing or removing
that declaration cancels a pending launch and cleans up a mounted tool.
Reading the page and getting its driver can start before the catalogue arrives.

## Read activity

For questions about recent activity, read a bounded slice of the relevant
app context. The event prefix is `events.iterate.com/gadgets/`.

| Fact | Meaning |
| --- | --- |
| `context-changed` | Workspace and optional reply thread on web or iOS. A null context clears the last one. |
| `visibility-changed` | Ephemeral app visibility. Backgrounding a tab leaves its layout intact. |
| `view-changed` | One document opened, changed state or closed. Web and iOS report the visible panes and select a document only when the focused pane identifies one. Live `views()` also accounts for backgrounding. Chrome reports `active` within a window. |
| `tool-activity` | Start, explicit submission or finish of a connected document tool, including its ID and who launched it. |

Web and iOS report tool activity for each connection to a view. A start
with `alreadyActive: true` means the tool was running when observation
began. A finish means the tool stopped or observation ended with the view.
If a person opens Grid and an agent stops it, both facts identify the
person as the launcher. Look for `submitted` to confirm that someone sent feedback.

A person can move on before the agent replies. Check the live object again.
Activity alone starts no turn. Keep input drafts, idle selections, URL
queries, fragments, screenshots and callable references out of these facts.
Read `stdlib/using-views` for the full example and `stdlib/demo-page` for
a guided session.

## Register and describe an app

A member with a grant can list a live object at the root. A browser cookie
alone cannot register a gadget. For a scoped Mac key, the member must have
approved the exact name. The key can register only the Mac kind.

```js
// desk is a live RPC target exposing describe() and status().
const handle = await itx.provide("itx.desk", desk, {
  gadget: "custom",
  onlyFromItself: true,
  presentation: { title: "Desk", icon: "💻", detail: "panel", room: "/agents/main" },
});
```

The optional `presentation` fields appear directly inside `metadata.gadget`
alongside `address`, `kind` and `online`. A manually set context title or
icon takes precedence. Keep credentials and private data out of these hints.

| Field | Accepted value |
| --- | --- |
| `title` | Nonblank display text, up to 80 characters |
| `icon` | Nonblank display text, up to 32 characters |
| `detail` | Name of an existing view on the app's context, up to 80 characters |
| `room` | Absolute context path for call history, up to 256 characters |

A view name or path segment starts with an ASCII letter or digit, followed
by letters, digits, dots, underscores or hyphens. Presentation grants no
access to a view, room or device. Local permission checks still apply.

`handle.registration` is a public receipt. A protected name with
`onlyFromItself: true` and a matching grant can also receive a receipt without
being listed. For work that must stay on one registration, use
`await itx.rpcStubs.bind("itx.desk", handle.registration)` while the receipt is
current. Use the binding's `target`, observe `ended()` and call `close()`
when finished. A replacement ends that binding. The receipt cannot restore
the private connection.

## Handle a registration ending

For a live lend, `await handle.lendEnded()` returns a `LendEnd` code from
`iterate/api`. The pager is the kernel's connection to the lender. It can
redial a dropped connection while the registration is still held.

| Code | Provider action |
| --- | --- |
| `lost` | The pager could not recover. If local policy permits, try one guarded renewal. |
| `disconnected` | The transport ended. Reauthenticate before restoring eligible providers. |
| `replaced` | Retire this registration. Let the new one serve calls, including during your own token handover. |
| `revoked` | Stop. The grant or rule no longer authorizes this registration. |
| `closed` | Stop. The pager closed normally. |
| `recalled` | Stop. The lender released the handle. |

`watchRegistration` from `iterate/reconnecting-rpc` owns a handle and calls
`ended(reason, error?)` on termination. A rejected `lendEnded()` reports
`disconnected`. Supply `renew()` only if it is safe to register again on
the same authenticated connection. The watcher invokes it once per lost
registration. Web and iOS can retry transient failures inside that callback.
A failed renewal ends the watch. A later loss of the new registration is
independent. Call the returned stop function to disarm the watcher and
dispose its handle.

For listed apps, the app context records `events.iterate.com/gadgets/lend-connected`
and `events.iterate.com/gadgets/lend-ended`. An end fact uses the same codes
in `payload.reason`, based on what the kernel observed. A recall or revocation
that reaches the kernel records `recalled` or `revoked`. A replacement on
the same grant can leave the app online with just a new connection fact.

The registration holds a dropped pager's place for 15 seconds. If the kernel saw a session
disconnect, it can report `disconnected`. If the pager simply disappeared,
the kernel records `lost` when grace expires, even if the lender tried to
stop. A disconnected client may never receive the live reason. An end takes
effect even if the catalogue write fails. See the [CLI provider guide](../tools/cli/src/README.md#provide)
for local file providers and daemon recovery.
