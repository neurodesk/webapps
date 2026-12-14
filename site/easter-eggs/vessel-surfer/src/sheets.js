// Keep Controls and Leaderboard usable when a WebGL browser has no Popover
// API. An unsupported :popover-open selector would abort the initial load.
export function bindSheets() {
  if ("showPopover" in HTMLElement.prototype && CSS.supports("selector(:popover-open)")) {
    const current = () => document.querySelector(".sheet:popover-open");
    return { current, close: () => current()?.hidePopover() };
  }

  let active;
  function close(restoreFocus = false) {
    if (!active) return;
    active.sheet.hidden = true;
    active.trigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) active.trigger.focus();
    active = null;
  }
  for (const sheet of document.querySelectorAll(".sheet")) {
    const trigger = document.querySelector(`.topbar [popovertarget="${sheet.id}"]`);
    const dismiss = sheet.querySelector(".close");
    sheet.hidden = true;
    sheet.removeAttribute("popover");
    trigger.setAttribute("aria-controls", sheet.id);
    trigger.setAttribute("aria-expanded", "false");
    trigger.addEventListener("click", () => {
      const toggleOff = active?.sheet === sheet;
      close();
      if (toggleOff) return;
      active = { sheet, trigger };
      sheet.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      dismiss.focus();
    });
    dismiss.addEventListener("click", () => close(true));
  }
  document.addEventListener("pointerdown", ({ target }) => {
    if (active && !active.sheet.contains(target) && !active.trigger.contains(target)) close();
  });
  document.addEventListener("keydown", (event) => {
    if (active && event.key === "Escape") {
      event.preventDefault();
      close(true);
    }
  });
  return { current: () => active?.sheet, close };
}
