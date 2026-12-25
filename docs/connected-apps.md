# Connected apps

An app lends a callable object to a mind with `provide()`. For example, a
provider registered as `itx.desk` can expose `await itx.desk.status()`. A
listed app also has a context at `/gadgets/live/desk`. The context holds
facts about the app. Call the object at its `itx` address.

## How the pieces fit

A **context** holds durable facts. An **object** answers live calls. A
**document** is the object for one open page. A **program** runs in that
page, borrows actions from the app showing it and returns methods of its own.

Trust programs installed in the mind. Every program opened on a document
gets the same actions, whoever opened it and whatever it is called. The
launcher is a useful fact for the history. A view’s own grants stay with the
programs in its HTML. The member session, browser origin, WebKit sandbox and
local device settings still determine what the app can actually offer.

Two web tabs and a Chrome profile can be three independent registrations.
Each can expose many objects. A phone can offer its open documents and its
hardware services through one connection. A hardware grant can end while a
document remains open. The catalogue only describes what to look up.

Keep short-lived work in RPC. For example, a selection tool can install a
handler in a document, hold a DOM node in a closure and return a method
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
A retry retains the original pair. These are hints about the request. If the person names a
different target, follow that choice. Ask when the target is ambiguous.

Web, iOS and Chrome list open documents with `views()`. Match the exact
`id`, then check the other facts against the request.

| App | Each entry |
| --- | --- |
| Web, iOS | `id`, `context`, `visible`, `selected`, `document` and `view`, `viewOffset` or `url` |
| Chrome | `id`, `tabId`, `url`, `active`, `document` |

- `id` names one open copy. It changes on reload or replacement.
- `viewOffset` is the event in `context` that declared the HTML, named or
  inline in Chat. Websites have none. One event can be open twice, so avoid
  acting on ambiguity.
- A web tab can reuse its app address on reload through session storage.
  Chrome’s numeric `tabId` persists across visits. Neither identifies the
  replacement document. Reacquire after navigation.
- Guest views, plain frames and screens the app supplies itself, such as
  review and consent, are never listed.

## Use a document

Web, iOS and Chrome share one document interface. Keep the `views()` result
in scope while using it. Disposing it releases the other entries too.

```js
using views = await app.views();
const doc = views.find(view => view.id === viewId)?.document;
if (!doc) throw Error("That document closed");
const text = await doc.run("export default ({root}) => ({open: () => root.innerText})");
```

| Call | Result |
| --- | --- |
| `run(source, args)` | One call in the live page. Its module returns an ordinary Cap’n Web value, including a Blob, stream or function. |
| `driver()` | Live page controls such as `getByRole` and `snapshot` |
| `tools()` | `tools` has `{id, label, active, launchedBy}` for each tool and running program. `launchedBy` is `"human"` or `"agent"` while it runs, and always `"page"` for the page’s own scripts. If the installed tools couldn’t be read, `error` says so. What is listed still works, and calling again retries. |
| `open(id, args)` | Starts a saved tool or joins its running instance. Only startup uses the arguments. |
| `open({id, source, capturesInput?}, args)` | What your own module returned from `open(itx, args)`. Choose an unused name. |
| `stop(id)` | Nothing. The program ends for everyone. Rejects for one of the page’s own scripts. |

For one card, run the program in that card’s iframe. The Chrome extension
and native website can lend a program `itx.screenshot()` for host pixels.
The examples in `stdlib/using-views` also cover a regular page with the
browser share picker. Each returns a Blob through `run`.

A document lasts as long as its page and connection. After navigation, a
reload or a disconnect, every call on it rejects, as do its driver and
locators. Call `views()` again for the current one. Nothing is replayed there.

A rendered page runs one program per ID, whoever started it. Say a
person turns on Layout grid, from a view’s Tools menu or a site’s dock, and
taps its button to 64 px. An agent opens the same ID to join them.

```js
using grid = await doc.open("grid");
await grid.spacing(); // 64, the size they tapped to
await grid.cycle(); // presses their button, which now reads 16 px
```

Releasing the methods leaves the grid on with that setting. Leave a tool the
person started running unless they ask you to stop it. If you only mean to
join, check its `active` in `(await doc.tools()).tools` first.

A program runs until `stop(id)`, its own `onDone()`, an edit to its installed
source or the end of the visit. Opening its ID with different source replaces
it. Ending it removes what it added to the page and runs its cleanup once. An
`open` still waiting for it rejects. A method that waits should reject when
`signal` aborts.

What `open` returned is an ordinary Cap’n Web value on the caller’s
connection. It works until the caller releases it or the connection drops,
even after the program ends. To take it away, end the connection.

A website’s own dock and the Chrome extension run in separate JavaScript
worlds on one page, with a document each. Neither can join the other’s
programs or reach its capabilities. While one runs an ID, the other’s
`open(id)` rejects with “already running on this page”.

A site’s Content Security Policy can block module imports. An ordinary
cross-origin iframe offers no document access.

## Write a program

In CodeMode, `turn.view()` accepts a self-contained function for either lifetime.
Only the function source is compiled in the page. Arguments and results travel
through Cap’n Web, including streams and callbacks.

```js
using view = await turn.view()
const doc = view.document
const title = await doc.run(() => document.title)
using count = await doc.open("count", n => ({ next: () => ++n }), 40)
await count.next() // 41
using same = await doc.open("count")
await same.next() // 42
await doc.stop("count")
```

The underlying RPC takes module source. Scripts in a view’s HTML
(`<script type="iterate/program">`), tools and source passed to `open` are all
written this way.

```js
const id = "heading-" + crypto.randomUUID();
const source = `export default ({ root }) => ({
  open: () => ({ text: selector => root.querySelector(selector)?.textContent })
})`;
try {
  using heading = await doc.open({ id, source });
  return await heading.text("h1");
} finally {
  await doc.stop(id);
}
```

- **Local.** The factory runs synchronously with only local things: `root`,
  the element to work in, and the program’s lifetime. `signal` aborts when it
  ends, `onCleanup(fn)` undoes its changes and `onDone()` ends it early.
- **Borrowed.** `open(itx)` can be async. `itx` holds data and actions, never
  a DOM element. It is exactly what was offered. If an action returns
  something live, release it in `onCleanup`.
  A script in a view’s HTML gets that view’s own `itx`, with
  its grants. A program opened on a document gets what the app lends there,
  such as `itx.page()` for the page controls. A signed-in conversation adds
  `itx.append(event)` and `itx.view`, the document’s own facts.
- **Returned.** What `open` returns goes to whoever opened the program. Return
  a plain object with methods, an `RpcTarget` or nothing. To hand on a
  reference from `itx`, return its `.dup()`. The original is only borrowed.

A script in a view’s HTML with an `id` is listed by `tools()` too, with
`launchedBy: "page"`. `open` it to share the instance the person is using.
Only its page ends it. Only the first script with an `id` runs.

Methods take and return any Cap’n Web value, including bytes, callbacks and
other live objects. Arguments are borrowed for one call. Take
`callback.dup()` to keep one past return and release it in `onCleanup`.

Put behavior in the program and let the app lend small operations. For
example, Pen uses `itx.beginDrawing()` where the pane offers it and draws on
a canvas otherwise. Any program on that pane can ask for the same drawing
object, wait for `finished()`, call `stop()` and release it. The iOS app only
implements the native operation.

A Gadgets provider can supply `panel()` returning `{source, device}`. Gadgets
opens that program with `{device, openContext}` and keeps the device
available during synchronous cleanup.

See `stdlib/using-views` for HTML views, `viewGrantEvents` authorization and
a tool shared by a person and an agent.

## Add a tool

Install a tool in a context with `events.iterate.com/program/set` and remove
it with `events.iterate.com/program/cleared`. Editing or removing that
declaration cancels a pending launch and ends a running copy. A second tap
cancels a pending launch too. Reading the page and getting its controls can
start before the installed tools arrive.

The SDK declares each bundled tool and its lazy import together in
`ui/app/builtins.js`. Chrome builds its panel buttons from declarations too. On a shared
tab, a tool declared `shared` runs in the shared document, where agents can
join it. The others stay private to the panel and hand it a draft to review.

## Read activity

For questions about recent activity, read a bounded slice of the relevant
app context. The event prefix is `events.iterate.com/gadgets/`.

| Fact | Meaning |
| --- | --- |
| `context-changed` | Workspace and optional reply thread on web or iOS. A null context clears the last one. |
| `visibility-changed` | Ephemeral app visibility. Backgrounding a tab leaves its layout intact. |
| `view-changed` | One document opened, changed state or closed. Web and iOS report the visible panes and select a document only when the focused pane identifies one. Live `views()` also accounts for backgrounding. Chrome reports `active` within a window. |
| `tool-activity` | Start or finish of a connected document tool, including its ID and who launched it. |

Web and iOS report tool activity for each connection to a view. A start
with `alreadyActive: true` means the tool was running when observation
began. A finish means the tool stopped or observation ended with the view.
If a person opens Grid and asks an agent to stop it, both facts identify the
person as the launcher.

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
