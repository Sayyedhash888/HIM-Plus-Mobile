/*
 * HIM+ UDE — Android shell glue
 * ---------------------------------------------------------------------------
 * Small DOM-side helper that works with him-mobile.css:
 *   - tracks which mode (Agent / IDE) is visible on <html> as classes
 *   - renders the floating "Sessions" button that opens the agent drawer
 *   - renders the backdrop that closes drawers
 *   - keeps the app's own open/closed state in sync with the mobile sheets
 *     (agent sidebar, agent inspector, IDE side panel)
 * Nothing here is required by window.him; the app boots without it.
 */
(function () {
  'use strict';

  var html = document.documentElement;
  var AGENT_ASIDE = 'main > div > div.flex.h-full > aside:first-child';
  var INSPECTOR_ASIDE = 'main > div > div.flex.h-full > section ~ aside';
  var EXPLORER_ASIDE = 'main > div > div.flex.h-full > div.w-16 + aside';
  var INSPECTOR_BTN = 'section.relative > div.flex.h-11 button[aria-label="Open inspector"], section.relative > div.flex.h-11 button[aria-label="Collapse inspector"]';

  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  ready(function () {
    // ------------------------------------------------------------- backdrop
    // Lives inside <main> so it shares the app's z-0 stacking context: the
    // drawers (z-45) sit above it, the top bar (z-50) stays interactive.
    var backdrop = document.createElement('div');
    backdrop.id = 'him-backdrop';
    backdrop.addEventListener('click', function () {
      if (html.classList.contains('him-inspector-open')) {
        // Clicking the app's own collapse button keeps its state in sync; the
        // header-button handler below clears our class and lets the app close.
        var collapse = document.querySelector('section.relative > div.flex.h-11 button[aria-label="Collapse inspector"]');
        if (collapse) {
          collapse.click();
          return;
        }
        html.classList.remove('him-inspector-open');
      }
      if (html.classList.contains('him-explorer-open')) {
        // The IDE keeps sidebarOpen in React state; tapping the active rail
        // button is the app's own "collapse sidebar" action.
        var active = document.querySelector('main > div > div.flex.h-full > div.w-16 > button.bg-ink-800');
        html.classList.remove('him-explorer-open');
        if (active) {
          active.click();
          return;
        }
      }
      html.classList.remove('him-drawer-open');
      html.classList.remove('him-explorer-open');
      html.classList.remove('him-inspector-open');
    });

    var mountTimer = setInterval(function () {
      var main = document.querySelector('main');
      if (!main) return;
      clearInterval(mountTimer);
      main.appendChild(backdrop);
    }, 50);

    // ------------------------------------------------------ sessions button
    var sessionsBtn = document.createElement('button');
    sessionsBtn.id = 'him-sessions-btn';
    sessionsBtn.type = 'button';
    sessionsBtn.setAttribute('aria-label', 'Sessions');
    sessionsBtn.innerHTML =
      '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>';
    sessionsBtn.addEventListener('click', function () {
      html.classList.remove('him-explorer-open');
      html.classList.remove('him-inspector-open');
      html.classList.toggle('him-drawer-open');
    });
    document.body.appendChild(sessionsBtn);

    // -------------------------------------------------------- mode tracking
    function syncMode() {
      var main = document.querySelector('main');
      if (!main) return;
      var active = main.querySelector(':scope > div[aria-hidden="false"]');
      var isAgent = false;
      var isIde = false;
      if (active && active.firstElementChild) {
        var inner = active.firstElementChild;
        if (inner.firstElementChild && inner.firstElementChild.tagName === 'ASIDE') isAgent = true;
        if (inner.querySelector(':scope > div.w-16')) isIde = true;
      }
      html.classList.toggle('him-mode-agent', isAgent);
      html.classList.toggle('him-mode-ide', isIde);
      if (!isAgent) {
        html.classList.remove('him-drawer-open');
        html.classList.remove('him-inspector-open');
      }
      if (!main.querySelector(EXPLORER_ASIDE)) html.classList.remove('him-explorer-open');
      if (!main.querySelector(INSPECTOR_ASIDE)) html.classList.remove('him-inspector-open');
    }

    // --------------------------------------------- IDE rail / explorer logic
    var VIEW_LABELS = { Explorer: 1, Search: 1, 'Source control': 1, 'Run and Debug': 1, Extensions: 1 };

    document.addEventListener(
      'click',
      function (event) {
        var target = event.target;
        if (!target || !target.closest) return;

        // 0) Agent inspector toggle in the header.
        var inspBtn = target.closest(INSPECTOR_BTN);
        if (inspBtn) {
          var sheetOpen = html.classList.contains('him-inspector-open');
          var stateOpen = inspBtn.getAttribute('aria-label') === 'Collapse inspector';
          if (!sheetOpen) {
            html.classList.add('him-inspector-open');
            if (stateOpen) {
              // App already thinks the inspector is open (its default): just
              // reveal the sheet instead of letting the click close it.
              event.stopPropagation();
              event.preventDefault();
            }
            // If the app thinks it is closed, its handler mounts the panel.
            return;
          }
          if (stateOpen) {
            // Let the app close it; the observer clears the class on unmount.
            html.classList.remove('him-inspector-open');
            return;
          }
          // Mismatch (sheet open, app closed): just hide the sheet.
          html.classList.remove('him-inspector-open');
          event.stopPropagation();
          event.preventDefault();
          return;
        }

        // 1) Rail buttons: turn the app's sidebar into a drawer the user opens
        //    explicitly, instead of a column that steals half the screen.
        var railBtn = target.closest('main > div > div.flex.h-full > div.w-16 > button');
        if (railBtn) {
          var label = railBtn.getAttribute('aria-label') || '';
          if (!VIEW_LABELS[label]) return;
          var aside = document.querySelector(EXPLORER_ASIDE);
          var open = html.classList.contains('him-explorer-open');
          var activeBtn = railBtn.classList.contains('bg-ink-800');
          if (open && activeBtn) {
            // Tapping the active view closes the drawer; let the app's own
            // handler run so its sidebarOpen state stays in sync.
            html.classList.remove('him-explorer-open');
            return;
          }
          if (!aside) {
            // App thinks the sidebar is closed; its handler will mount it.
            html.classList.add('him-explorer-open');
            return;
          }
          if (activeBtn) {
            // App thinks it is open but our drawer was dismissed (file tap):
            // just reveal it again and swallow the toggle.
            event.stopPropagation();
            event.preventDefault();
            html.classList.add('him-explorer-open');
            return;
          }
          // Switching to another view while the app's sidebar is already open.
          html.classList.add('him-explorer-open');
          return;
        }

        // 2) Explorer rows: tapping a file opens it; tuck the drawer away.
        var explorerAside = target.closest(EXPLORER_ASIDE);
        if (explorerAside) {
          var row = target.closest('[role="button"]');
          if (row) {
            var isFolder = !!row.querySelector('svg.lucide-chevron-right, svg.lucide-chevron-down, .lucide-chevron-right, .lucide-chevron-down');
            if (!isFolder) {
              setTimeout(function () {
                html.classList.remove('him-explorer-open');
              }, 140);
            }
          }
          return;
        }

        // 3) Agent sidebar: picking or creating a session reveals the chat.
        var agentAside = target.closest(AGENT_ASIDE);
        if (agentAside && html.classList.contains('him-drawer-open')) {
          var inList = target.closest('.thin-scrollbar');
          var newAgent = target.closest('div.relative.shrink-0 > div > button:first-child');
          if (inList || newAgent) {
            setTimeout(function () {
              html.classList.remove('him-drawer-open');
            }, 160);
          }
        }
      },
      true,
    );

    // Keep mode classes in sync with React renders.
    var scheduled = false;
    var observer = new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(function () {
        scheduled = false;
        syncMode();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-hidden'] });
    syncMode();
  });
})();
