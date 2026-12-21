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
references for the other entries too.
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

`doc.run({source, id}, ...args)` returns the module’s exact Cap’n Web result,
including `undefined`, a function or another live reference. The ID is
optional. The return value belongs to the caller independently of the
attachment. A returned function can call `env.open("Plan")` even after
`doc.stop(id)` ends the attachment, while the document owns the host
environment for the visit. RPC arguments are borrowed until the call returns.
To keep a callback, take `callback.dup()` and release the copy when its owner
is disposed. To return a shared stub itself while keeping the original, return
a duplicate. Reading `env.signal` keeps an attachment active. Register
`env.onCleanup(fn)` for imperative teardown. Repeating an ID
replaces the running attachment. The caller can use `await doc.stop(id)` and
the program can call `env.onDone()`. Use `await env.page()` for the driver.
A website’s Content Security Policy can block module imports. Transport
limits still apply. An ordinary cross-origin iframe without a cooperating
page offers no document access.

A view is HTML that gives a sandboxed DOM root in inline Chat or a named view.
Zero or many programs attach to any element as
`export default function (root, env, ...args)`, with host capabilities on
`env`. In HTML frames, each `<script type="iterate/program">` attaches
independently to `document.body`. Stop or rebind aborts `env.signal` and runs
`env.onCleanup` while leaving the DOM intact. One view grant hashes literal
HTML and `narrow` via `viewGrantAddress` in `stdlib/contracts/view.js` (`LIVE`
is one example), separate from program identity. On unnarrowed literal HTML
views without `metadata.tool`, a signed-in host’s `resolveHtml(metadata, container)`
mounts only its installed HTML and capabilities, keeping review and consent
local. Named HTML views stay attachable through the document API. Publish a
reusable tool as a named `text/javascript` `view/set` with `metadata.tool = true`
exporting the same default function. See `stdlib/using-views` for a shared
counter example.
In an owned context, `await env.origin()` supplies `{surface, fromApp?}` for
anchored feedback. Append the event with `await env.append({type, payload})`.
After a person submits feedback successfully, call `env.submitted?.()` to
record the action. Appending an event alone says nothing about user intent.
A provider can also supply a Gadgets panel using `panel()` to return
`{source, device}`. Gadgets calls the module with `(root, env, device)` and
supplies `env.openContext` to open another view. A local provider can
supply its function as `start` with a live device. The program owns its DOM,
renderer and subscriptions. The surrounding card provides a root and keeps
the device available during synchronous cleanup.

## Add a program

Choose the root and pass the objects the program needs. Put its behavior
in the program. For example, Pen uses the pane’s `env.beginDrawing()` when
available and draws on a canvas otherwise. Any installed program on that
pane can ask for the same drawing object, wait for `finished()`, call
`stop()` and release it. The iOS host only implements the native operation.

Use a `view/set` event for an installed tool. The bundled JS modules export
their own declarations alongside their implementations. The runner takes
the catalogue as input. It handles activation, replacement and cleanup
without checking a tool’s name. Chrome builds its panel buttons from the
same declarations it runs. Local review programs receive a draft sink.
Connecting a tab to a mind gives it the document API, independently of the
local review panel.

An attached host offers its environment once per document visit. It sends
the names, icons and revisions of installed tools to the document. The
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
