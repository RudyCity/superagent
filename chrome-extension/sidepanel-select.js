// r-ui accessible select: progressive enhancement for the sidepanel's native
// <select> controls. Native selects are banned by the skill's form policy
// because their OS popups break dark themes and cannot be searched.
//
// The native element stays in the DOM (visually hidden, still forms-valid):
// the trigger writes back through `select.value` + a dispatched `change`, so
// every existing handler keeps working unchanged.

(function () {
  const OPEN_CLASS = "rui-select-open";
  const state = new WeakMap();

  function optionText(option) {
    return option ? (option.textContent || "").trim() : "";
  }

  function selectedLabel(select) {
    const option = select.options[select.selectedIndex];
    return optionText(option) || "Select...";
  }

  function isDisabled(select) {
    return select.disabled || select.getAttribute("aria-disabled") === "true";
  }

  function clampPosition(trigger, popover) {
    const rect = trigger.getBoundingClientRect();
    const margin = 6;
    popover.style.minWidth = Math.max(180, Math.min(rect.width, 320)) + "px";
    popover.style.left = Math.min(
      Math.max(margin, rect.left),
      Math.max(margin, window.innerWidth - popover.offsetWidth - margin)
    ) + "px";
    const below = rect.bottom + margin;
    const above = rect.top - popover.offsetHeight - margin;
    const fitsBelow = below + popover.offsetHeight < window.innerHeight - margin;
    popover.style.top = (fitsBelow ? below : Math.max(margin, above)) + "px";
  }

  function build(select) {
    if (select.dataset.ruiSelectReady === "true") return;
    select.dataset.ruiSelectReady = "true";
    select.classList.add("rui-native-select");
    select.setAttribute("aria-hidden", "true");
    select.tabIndex = -1;

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "rui-select-trigger";
    trigger.setAttribute("role", "combobox");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-label", select.getAttribute("title") || "Select an option");

    const label = document.createElement("span");
    label.className = "rui-select-label";
    const chevron = document.createElement("span");
    chevron.className = "rui-select-chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = "⌄";
    trigger.appendChild(label);
    trigger.appendChild(chevron);

    const popover = document.createElement("div");
    popover.className = "rui-select-popover hidden";
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", trigger.getAttribute("aria-label"));

    const search = document.createElement("input");
    search.type = "text";
    search.className = "rui-select-search hidden";
    search.placeholder = "Filter...";
    search.setAttribute("aria-label", "Filter options");

    const list = document.createElement("div");
    list.className = "rui-select-list";
    list.setAttribute("role", "listbox");
    list.id = (select.id || "rui-select") + "-listbox";
    trigger.setAttribute("aria-controls", list.id);

    popover.appendChild(search);
    popover.appendChild(list);

    if (select.nextSibling) {
      select.parentNode.insertBefore(trigger, select.nextSibling);
    } else {
      select.parentNode.appendChild(trigger);
    }
    document.body.appendChild(popover);

    const entry = { trigger, popover, search, list, label, activeIndex: -1, options: [] };
    state.set(select, entry);

    function syncLabel() {
      const text = selectedLabel(select);
      label.textContent = text;
      trigger.title = text;
    }

    function close(restoreFocus) {
      popover.classList.add("hidden");
      trigger.setAttribute("aria-expanded", "false");
      document.body.classList.remove(OPEN_CLASS);
      entry.activeIndex = -1;
      if (restoreFocus) trigger.focus();
    }

    function choose(index) {
      const option = select.options[index];
      if (!option) return;
      select.selectedIndex = index;
      select.dispatchEvent(new Event("input", { bubbles: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
      syncLabel();
      close(true);
    }

    function render(filterText) {
      const needle = String(filterText || "").trim().toLowerCase();
      list.textContent = "";
      entry.options = [];
      const entries = Array.from(select.options);
      entries.forEach(function (option, index) {
        if (needle && !optionText(option).toLowerCase().includes(needle)) return;
        const row = document.createElement("div");
        row.className = "rui-select-option";
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", index === select.selectedIndex ? "true" : "false");
        row.dataset.index = String(index);
        row.textContent = optionText(option) || "(empty)";
        row.addEventListener("click", function (event) {
          event.stopPropagation();
          choose(index);
        });
        list.appendChild(row);
        entry.options.push(row);
      });
      if (entry.options.length === 0) {
        const empty = document.createElement("div");
        empty.className = "rui-select-empty";
        empty.textContent = "No matches";
        list.appendChild(empty);
      }
      entry.activeIndex = entry.options.findIndex(function (row) {
        return row.getAttribute("aria-selected") === "true";
      });
      highlight(entry.activeIndex);
    }

    function highlight(index) {
      entry.activeIndex = index;
      entry.options.forEach(function (row, i) {
        row.classList.toggle("is-active", i === index);
      });
      const active = entry.options[index];
      if (active && typeof active.scrollIntoView === "function") {
        active.scrollIntoView({ block: "nearest" });
      }
    }

    function open() {
      if (isDisabled(select)) return;
      render("");
      search.value = "";
      search.classList.toggle("hidden", select.options.length <= 6);
      popover.classList.remove("hidden");
      trigger.setAttribute("aria-expanded", "true");
      document.body.classList.add(OPEN_CLASS);
      clampPosition(trigger, popover);
      if (select.options.length > 6) {
        search.focus();
      } else {
        popover.querySelector(".rui-select-option")?.focus?.();
        trigger.focus();
      }
    }

    trigger.addEventListener("click", function (event) {
      event.stopPropagation();
      if (popover.classList.contains("hidden")) open();
      else close(true);
    });

    trigger.addEventListener("keydown", function (event) {
      if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        if (popover.classList.contains("hidden")) open();
      }
    });

    search.addEventListener("input", function () {
      render(search.value);
    });

    popover.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (entry.options.length === 0) return;
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const next = (entry.activeIndex + delta + entry.options.length) % entry.options.length;
        highlight(next);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const row = entry.options[entry.activeIndex];
        if (row) choose(Number(row.dataset.index));
      }
    });

    document.addEventListener("click", function (event) {
      if (popover.classList.contains("hidden")) return;
      if (popover.contains(event.target) || trigger.contains(event.target)) return;
      close(false);
    });

    window.addEventListener("resize", function () {
      if (!popover.classList.contains("hidden")) clampPosition(trigger, popover);
    });

    select.addEventListener("change", syncLabel);
    if (typeof MutationObserver === "function") {
      new MutationObserver(function () {
        syncLabel();
        if (!popover.classList.contains("hidden")) render(search.value);
      }).observe(select, { childList: true, subtree: true });
    }
    // Some panels assign `select.value` programmatically; keep the label honest.
    setInterval(function () {
      if (document.hidden) return;
      if (label.textContent !== selectedLabel(select)) syncLabel();
    }, 750);

    syncLabel();
  }

  function init() {
    document.querySelectorAll("select[data-rui-select]").forEach(build);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
