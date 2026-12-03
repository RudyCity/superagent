/* Accessible combobox layer for the side panel.

   Every <select data-rui-select> keeps its native element (visually hidden,
   still the source of truth for form logic) and gains a combobox trigger plus
   a fixed-position listbox popover. Choosing an option writes back through
   `select.value` and dispatches a bubbling `change` so existing listeners keep
   firing unchanged.

   Public surface:
     window.SidepanelSelect.init()               - idempotent enhancement pass
     window.SidepanelSelect.refresh(selectOrId)  - force a re-sync for one or all */

window.SidepanelSelect = (function () {
  "use strict";

  var POLL_INTERVAL_MS = 500;
  var registry = new Map();
  var initialized = false;
  var openEntry = null;
  var pollTimer = null;
  var counter = 0;

  function byId(id) {
    return document.getElementById(id);
  }

  function optionLabel(option) {
    if (!option) return "";
    var text = option.label != null && option.label !== "" ? option.label : option.textContent;
    return String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  }

  function selectedLabel(select) {
    var index = select.selectedIndex;
    if (index < 0 || index >= select.options.length) return "";
    return optionLabel(select.options[index]);
  }

  function placeholderFor(select) {
    if (!select.options.length) return "No options";
    return "Select\u2026";
  }

  function optionsSignature(select) {
    var parts = [];
    for (var i = 0; i < select.options.length; i += 1) {
      var option = select.options[i];
      parts.push(
        String(option.value) + "\u0001" +
        optionLabel(option) + "\u0001" +
        (option.disabled ? "1" : "0")
      );
    }
    return parts.join("\u0002");
  }

  function labelFor(select) {
    var ariaLabel = select.getAttribute("aria-label");
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
    var labelledBy = select.getAttribute("aria-labelledby");
    if (labelledBy) {
      var parts = [];
      labelledBy.split(/\s+/).forEach(function (id) {
        var node = byId(id);
        if (node && node.textContent && node.textContent.trim()) parts.push(node.textContent.trim());
      });
      if (parts.length) return parts.join(" ");
    }
    var host = select.closest ? select.closest("label") : null;
    if (host) {
      var caption = host.querySelector(".field-label");
      if (caption && caption.textContent && caption.textContent.trim()) return caption.textContent.trim();
    }
    return "Select option";
  }

  function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
  }

  function positionPopover(entry) {
    var rect = entry.trigger.getBoundingClientRect();
    var popover = entry.popover;
    var gap = 4;
    var margin = 8;
    popover.style.minWidth = Math.max(160, Math.round(rect.width)) + "px";
    var width = popover.offsetWidth || 160;
    var height = popover.offsetHeight || 0;
    var viewportWidth = window.innerWidth || document.documentElement.clientWidth || 360;
    var viewportHeight = window.innerHeight || document.documentElement.clientHeight || 600;
    var left = clamp(rect.left, margin, Math.max(margin, viewportWidth - width - margin));
    var top = rect.bottom + gap;
    if (top + height > viewportHeight - margin) {
      top = Math.max(margin, rect.top - height - gap);
    }
    popover.style.left = Math.round(left) + "px";
    popover.style.top = Math.round(top) + "px";
  }

  function setActive(entry, index) {
    var count = entry.optionEls.length;
    if (index < 0 || index >= count) {
      entry.activeIndex = -1;
      entry.trigger.removeAttribute("aria-activedescendant");
      for (var i = 0; i < count; i += 1) entry.optionEls[i].classList.remove("is-focused");
      return;
    }
    entry.activeIndex = index;
    for (var j = 0; j < count; j += 1) {
      entry.optionEls[j].classList.toggle("is-focused", j === index);
    }
    var row = entry.optionEls[index];
    entry.trigger.setAttribute("aria-activedescendant", row.id);
    if (row && typeof row.scrollIntoView === "function") {
      try {
        row.scrollIntoView({ block: "nearest" });
      } catch (error) {
        // Older engines may reject the options object; scrolling is cosmetic.
      }
    }
  }

  function moveActive(entry, delta) {
    var count = entry.optionEls.length;
    if (!count) return;
    var index = entry.activeIndex;
    for (var step = 0; step < count; step += 1) {
      index = (index + delta + count) % count;
      var option = entry.select.options[index];
      if (option && !option.disabled) {
        setActive(entry, index);
        return;
      }
    }
  }

  function jumpActive(entry, toEnd) {
    var count = entry.optionEls.length;
    if (!count) return;
    var step = toEnd ? -1 : 1;
    var index = toEnd ? count - 1 : 0;
    for (var guard = 0; guard < count; guard += 1) {
      var option = entry.select.options[index];
      if (option && !option.disabled) {
        setActive(entry, index);
        return;
      }
      index += step;
    }
  }

  function renderOptions(entry) {
    var select = entry.select;
    var list = entry.list;
    while (list.firstChild) list.removeChild(list.firstChild);
    entry.optionEls = [];
    entry.activeIndex = -1;

    for (var i = 0; i < select.options.length; i += 1) {
      var option = select.options[i];
      var row = document.createElement("li");
      row.className = "rui-select-option";
      row.setAttribute("role", "option");
      row.id = entry.listId + "-option-" + i;
      row.setAttribute("aria-selected", i === select.selectedIndex ? "true" : "false");
      row.dataset.index = String(i);
      row.textContent = optionLabel(option) || "(empty)";
      if (option.disabled) {
        row.setAttribute("aria-disabled", "true");
      }
      (function (index) {
        row.addEventListener("click", function (event) {
          event.preventDefault();
          event.stopPropagation();
          choose(entry, index);
        });
      })(i);
      list.appendChild(row);
      entry.optionEls.push(row);
    }

    if (select.options.length === 0) {
      var empty = document.createElement("li");
      empty.className = "rui-select-empty";
      empty.textContent = "No options";
      list.appendChild(empty);
    }

    entry.signature = optionsSignature(select);
  }

  function syncSelected(entry) {
    var selectedIndex = entry.select.selectedIndex;
    for (var i = 0; i < entry.optionEls.length; i += 1) {
      var row = entry.optionEls[i];
      var next = i === selectedIndex ? "true" : "false";
      if (row.getAttribute("aria-selected") !== next) row.setAttribute("aria-selected", next);
    }
  }

  function syncTrigger(entry) {
    var select = entry.select;
    var text = selectedLabel(select);
    if (!text) text = placeholderFor(select);
    if (entry.valueEl.textContent !== text) entry.valueEl.textContent = text;
    if (entry.trigger.title !== text) entry.trigger.title = text;
    var disabled = Boolean(select.disabled);
    if (entry.trigger.disabled !== disabled) entry.trigger.disabled = disabled;
    entry.trigger.setAttribute("aria-disabled", disabled ? "true" : "false");
    if (disabled && entry.open) closePopover(entry, false);
  }

  function sync(entry) {
    if (!entry) return;
    if (!entry.select.isConnected) {
      destroy(entry);
      return;
    }
    var signature = optionsSignature(entry.select);
    if (signature !== entry.signature) {
      entry.signature = signature;
      renderOptions(entry);
      if (entry.open) positionPopover(entry);
    }
    syncSelected(entry);
    syncTrigger(entry);
  }

  function closePopover(entry, focusTrigger) {
    if (!entry) return;
    entry.open = false;
    entry.popover.classList.add("hidden");
    entry.trigger.setAttribute("aria-expanded", "false");
    entry.trigger.removeAttribute("aria-activedescendant");
    entry.activeIndex = -1;
    if (openEntry === entry) openEntry = null;
    if (focusTrigger && entry.trigger.isConnected) {
      try {
        entry.trigger.focus();
      } catch (error) {
        // Focus can be refused while the panel is hidden; ignore.
      }
    }
  }

  function openPopover(entry, mode) {
    if (!entry || entry.select.disabled) return;
    if (openEntry && openEntry !== entry) closePopover(openEntry, false);
    renderOptions(entry);
    entry.open = true;
    entry.popover.classList.remove("hidden");
    entry.trigger.setAttribute("aria-expanded", "true");
    openEntry = entry;

    var count = entry.select.options.length;
    if (!count) {
      setActive(entry, -1);
    } else {
      var active = entry.select.selectedIndex;
      if (active < 0 || active >= count) active = 0;
      if (mode === "last") active = count - 1;
      setActive(entry, active);
    }
    positionPopover(entry);
  }

  function choose(entry, index) {
    if (!entry) return;
    var select = entry.select;
    var option = select.options[index];
    if (!option || option.disabled) return;
    if (select.selectedIndex !== index) {
      select.selectedIndex = index;
      select.value = option.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    sync(entry);
    closePopover(entry, true);
  }

  function handleTriggerKeydown(entry, event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    var key = event.key;
    if (key === "ArrowDown") {
      event.preventDefault();
      if (entry.open) moveActive(entry, 1);
      else openPopover(entry, "selected");
      return;
    }
    if (key === "ArrowUp") {
      event.preventDefault();
      if (entry.open) moveActive(entry, -1);
      else openPopover(entry, "last");
      return;
    }
    if (key === "Enter" || key === " " || key === "Spacebar") {
      event.preventDefault();
      // Browsers that still synthesise a click for the key would toggle the
      // popover a second time; consume that click explicitly.
      entry.suppressClick = true;
      window.setTimeout(function () {
        entry.suppressClick = false;
      }, 0);
      if (!entry.open) {
        openPopover(entry, "selected");
        return;
      }
      if (entry.activeIndex >= 0) choose(entry, entry.activeIndex);
      return;
    }
    if (key === "Home") {
      if (!entry.open) return;
      event.preventDefault();
      jumpActive(entry, false);
      return;
    }
    if (key === "End") {
      if (!entry.open) return;
      event.preventDefault();
      jumpActive(entry, true);
      return;
    }
    if (key === "Escape") {
      if (!entry.open) return;
      event.preventDefault();
      event.stopPropagation();
      closePopover(entry, true);
      return;
    }
    if (key === "Tab" && entry.open) {
      closePopover(entry, false);
    }
  }

  function onDocumentKeydown(event) {
    if (!openEntry) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closePopover(openEntry, true);
      return;
    }
    if (event.key === "Tab") {
      closePopover(openEntry, false);
    }
  }

  function onDocumentClick(event) {
    if (!openEntry) return;
    var target = event.target;
    if (target && openEntry.wrapper.contains(target)) return;
    closePopover(openEntry, false);
  }

  function onViewportChange() {
    if (openEntry) positionPopover(openEntry);
  }

  function destroy(entry) {
    if (!entry) return;
    if (openEntry === entry) closePopover(entry, false);
    if (entry.observer) {
      entry.observer.disconnect();
      entry.observer = null;
    }
    registry.delete(entry.select);
    if (entry.wrapper && entry.wrapper.parentNode) entry.wrapper.parentNode.removeChild(entry.wrapper);
  }

  function build(select) {
    if (!select || select.tagName !== "SELECT" || !select.parentNode) return null;
    var existing = registry.get(select);
    if (existing) return existing;

    select.classList.add("rui-native-select");
    select.setAttribute("aria-hidden", "true");
    select.tabIndex = -1;

    var wrapper = document.createElement("div");
    wrapper.className = "rui-select";

    var trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "rui-select-trigger";
    trigger.setAttribute("role", "combobox");
    trigger.setAttribute("aria-haspopup", "listbox");
    trigger.setAttribute("aria-expanded", "false");

    var valueEl = document.createElement("span");
    valueEl.className = "rui-select-value";

    var caret = document.createElement("span");
    caret.className = "rui-select-caret";
    caret.setAttribute("aria-hidden", "true");

    trigger.appendChild(valueEl);
    trigger.appendChild(caret);

    counter += 1;
    var listId = (select.id || "rui-select-" + counter) + "-listbox";
    var popover = document.createElement("div");
    popover.className = "rui-select-popover hidden";
    var list = document.createElement("ul");
    list.className = "rui-select-list";
    list.setAttribute("role", "listbox");
    list.id = listId;
    popover.appendChild(list);
    wrapper.appendChild(trigger);
    wrapper.appendChild(popover);

    select.parentNode.insertBefore(wrapper, select.nextSibling);

    var entry = {
      select: select,
      wrapper: wrapper,
      trigger: trigger,
      popover: popover,
      list: list,
      listId: listId,
      valueEl: valueEl,
      optionEls: [],
      signature: "",
      activeIndex: -1,
      open: false,
      suppressClick: false,
      observer: null
    };
    registry.set(select, entry);

    trigger.setAttribute("aria-controls", listId);
    trigger.setAttribute("aria-label", labelFor(select));

    trigger.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
      if (entry.suppressClick) {
        entry.suppressClick = false;
        return;
      }
      if (entry.open) closePopover(entry, false);
      else openPopover(entry, "selected");
    });
    trigger.addEventListener("keydown", function (event) {
      handleTriggerKeydown(entry, event);
    });
    popover.addEventListener("click", function (event) {
      event.preventDefault();
      event.stopPropagation();
    });
    select.addEventListener("change", function () {
      sync(entry);
    });

    if (typeof MutationObserver === "function") {
      var observer = new MutationObserver(function () {
        if (!select.isConnected) {
          observer.disconnect();
          return;
        }
        sync(entry);
      });
      observer.observe(select, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["disabled", "label"]
      });
      entry.observer = observer;
    }

    sync(entry);
    return entry;
  }

  function startPolling() {
    if (pollTimer || typeof window.setInterval !== "function") return;
    pollTimer = window.setInterval(function () {
      if (document.hidden) return;
      var entries = [];
      registry.forEach(function (entry) {
        entries.push(entry);
      });
      for (var i = 0; i < entries.length; i += 1) sync(entries[i]);
    }, POLL_INTERVAL_MS);
  }

  function resolveSelects(target) {
    var selects = [];
    if (target === undefined || target === null) {
      var nodes = document.querySelectorAll("select[data-rui-select]");
      for (var i = 0; i < nodes.length; i += 1) selects.push(nodes[i]);
      return selects;
    }
    if (typeof target === "string") {
      var found = byId(target);
      if (!found) {
        try {
          found = document.querySelector(target);
        } catch (error) {
          found = null;
        }
      }
      if (found && found.tagName === "SELECT") selects.push(found);
      return selects;
    }
    if (target.tagName === "SELECT") selects.push(target);
    return selects;
  }

  function refresh(target) {
    var selects = resolveSelects(target);
    var synced = 0;
    for (var i = 0; i < selects.length; i += 1) {
      var select = selects[i];
      var entry = registry.get(select);
      if (!entry) entry = build(select);
      if (!entry) continue;
      sync(entry);
      synced += 1;
    }
    return synced;
  }

  function init() {
    if (!initialized) {
      initialized = true;
      document.addEventListener("click", onDocumentClick);
      document.addEventListener("keydown", onDocumentKeydown);
      window.addEventListener("resize", onViewportChange);
      window.addEventListener("scroll", onViewportChange, true);
      startPolling();
    }
    return refresh();
  }

  return {
    init: init,
    refresh: refresh
  };
})();
