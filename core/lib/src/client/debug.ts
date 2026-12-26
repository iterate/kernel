export function installDebug(info: () => string) {
  let menu: HTMLDialogElement | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  function debug() {
    if (menu?.open) return menu.close();
    const dialog = menu = document.createElement("dialog");
    const text = document.createElement("pre"), copy = document.createElement("button"), close = document.createElement("button");
    dialog.style.cssText = "max-width:min(86vw,36rem);border:1px solid #888;border-radius:12px;color-scheme:light dark";
    text.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;user-select:text";
    text.textContent = info();
    copy.textContent = "Copy debug instructions";
    copy.onclick = async () => {
      try { await navigator.clipboard.writeText(text.textContent ?? ""); copy.textContent = "Copied"; }
      catch { copy.textContent = "Select and copy the text above"; }
    };
    close.textContent = "Close";
    close.onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    dialog.replaceChildren("Iterate Debug", text, copy, close);
    document.body.appendChild(dialog);
    dialog.showModal();
  }
  if (typeof window !== "undefined") {
    window.addEventListener("keydown", e => {
      if (!e.repeat && e.code === "KeyI" && e.shiftKey && e.altKey && e.metaKey !== e.ctrlKey) {
        e.preventDefault();
        debug();
      }
    }, true);
    const cancel = () => clearTimeout(timer);
    window.addEventListener("touchstart", e => {
      cancel();
      if (e.touches.length === 2) timer = setTimeout(debug, 1500);
    }, {capture:true, passive:true});
    for (const event of ["touchmove", "touchend", "touchcancel", "blur", "pagehide"])
      window.addEventListener(event, cancel, true);
  }
  return debug;
}
