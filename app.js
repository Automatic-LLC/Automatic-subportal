/* Automatic sub portal (v1.15) — all page behavior.
 *
 * The invite token comes from the URL hash (#<token>) and is the sub's only
 * credential. Every call goes to the token-checked RPCs in Cloud/schema.sql:
 *   POST {url}/rest/v1/rpc/<fn>                      JSON in / JSON out
 *   GET/POST {url}/storage/v1/object/<bucket>/<path> PDF bytes (grant-gated)
 * No library, no build step — plain fetch, mirroring the desktop app's
 * system/cloud_client.py.
 */
(function () {
  "use strict";

  var CLOUD = window.FND_CLOUD || {};
  var RPC_TIMEOUT_MS = 10000;
  var FILE_TIMEOUT_MS = 120000;
  var MAX_BID_BYTES = 25 * 1024 * 1024; // mirror of the `bids` bucket cap

  // Trade names for the header chips — mirrors Config.py CSI_DIVISIONS.
  //
  // v1.22.4 round 12: regenerated from Config so the two can't drift. It had
  // gone stale — ten divisions missing (a sub invited to Div 40 saw a bare
  // number) and two titles wrong against the published standard.
  //
  // **CSI ONLY — and now only a FALLBACK.** A company on the NAHB set numbers
  // its divisions 1-10 by build order, so resolving those through this table
  // told a sub bidding "5 Rough Structure" that they were bidding "5 Metals".
  // Fixed in v1.22.5: the invite carries `division_labels` (the GC's own trade
  // names for its own codes) and `divisionChip` prefers them. This table is
  // what an older invite, which has no labels, still falls back to.
  var CSI_NAMES = {
    0: "Procurement and Contracting Requirements",
    1: "General Requirements",
    2: "Existing Conditions",
    3: "Concrete",
    4: "Masonry",
    5: "Metals",
    6: "Wood, Plastics, and Composites",
    7: "Thermal and Moisture Protection",
    8: "Openings",
    9: "Finishes",
    10: "Specialties",
    11: "Equipment",
    12: "Furnishings",
    13: "Special Construction",
    14: "Conveying Equipment",
    21: "Fire Suppression",
    22: "Plumbing",
    23: "HVAC",
    25: "Integrated Automation",
    26: "Electrical",
    27: "Communications",
    28: "Electronic Safety and Security",
    31: "Earthwork",
    32: "Exterior Improvements",
    33: "Utilities",
    34: "Transportation",
    35: "Waterway and Marine Construction",
    40: "Process Interconnections",
    41: "Material Processing and Handling Equipment",
    42: "Process Heating, Cooling, and Drying Equipment",
    43: "Process Gas and Liquid Handling and Storage",
    44: "Pollution and Waste Control Equipment",
    45: "Industry-Specific Manufacturing Equipment",
    46: "Water and Wastewater Equipment",
    48: "Electrical Power Generation"
  };

  var token = (location.hash || "").replace(/^#/, "").trim();
  var project = null;          // sub_get_project payload
  var chosenFile = null;       // File selected for Submit Bid
  var msgTimer = null;         // 60s refresh while the Job Board tab is open

  function $(id) { return document.getElementById(id); }

  // localStorage is namespaced per token so two invites on one phone
  // don't share names/visit markers.
  var STORE_PREFIX = "auto:";
  var LEGACY_STORE_PREFIX = "fnd:";   // pre-rename; read once, then carried over
  function storeKey(suffix, prefix) {
    return (prefix || STORE_PREFIX) + token.slice(0, 12) + ":" + suffix;
  }
  function storeGet(suffix) {
    try {
      var v = localStorage.getItem(storeKey(suffix));
      if (v === null) {
        // A sub who opened this page before the rename has their name and
        // last-visit marker under the old prefix. Carry it over instead of
        // making them retype their name and see every file as new again.
        v = localStorage.getItem(storeKey(suffix, LEGACY_STORE_PREFIX));
        if (v !== null) { localStorage.setItem(storeKey(suffix), v); }
      }
      return v;
    } catch (e) { return null; }
  }
  function storeSet(suffix, value) {
    try { localStorage.setItem(storeKey(suffix), value); } catch (e) { /* private mode */ }
  }

  // ------------------------------------------------------------- transport

  function rpc(name, payload) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, RPC_TIMEOUT_MS);
    return fetch(CLOUD.url + "/rest/v1/rpc/" + encodeURIComponent(name), {
      method: "POST",
      headers: {
        "apikey": CLOUD.anonKey,
        "Authorization": "Bearer " + CLOUD.anonKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload || {}),
      signal: ctrl.signal
    }).then(function (resp) {
      clearTimeout(timer);
      if (!resp.ok) {
        return resp.json().catch(function () { return {}; }).then(function (body) {
          var err = new Error(body.message || ("HTTP " + resp.status));
          err.unauthorized = (body.message === "unauthorized");
          throw err;
        });
      }
      return resp.text().then(function (t) { return t ? JSON.parse(t) : {}; });
    }).catch(function (e) {
      clearTimeout(timer);
      throw e;
    });
  }

  function storagePath(bucket, path) {
    // keep the / separators, encode everything else (mirrors urllib.parse.quote)
    return CLOUD.url + "/storage/v1/object/" +
      encodeURIComponent(bucket) + "/" +
      encodeURIComponent(path).replace(/%2F/gi, "/");
  }

  function fetchFile(bucket, path) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, FILE_TIMEOUT_MS);
    return fetch(storagePath(bucket, path), {
      headers: { "apikey": CLOUD.anonKey, "Authorization": "Bearer " + CLOUD.anonKey },
      signal: ctrl.signal
    }).then(function (resp) {
      clearTimeout(timer);
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return resp.blob();
    }).catch(function (e) {
      clearTimeout(timer);
      throw e;
    });
  }

  function uploadFile(bucket, path, file) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, FILE_TIMEOUT_MS);
    return fetch(storagePath(bucket, path), {
      method: "POST",
      headers: {
        "apikey": CLOUD.anonKey,
        "Authorization": "Bearer " + CLOUD.anonKey,
        "Content-Type": "application/pdf",
        "x-upsert": "true"
      },
      body: file,
      signal: ctrl.signal
    }).then(function (resp) {
      clearTimeout(timer);
      if (!resp.ok) throw new Error("upload failed (HTTP " + resp.status + ")");
      return true;
    }).catch(function (e) {
      clearTimeout(timer);
      throw e;
    });
  }

  // ------------------------------------------------------------ formatting

  function esc(s) {
    // v1.22.5 round 5 — quotes too. textContent->innerHTML escapes < > &
    // only, and a value placed inside an attribute (data-code="…") could
    // otherwise close the attribute and add its own.
    var d = document.createElement("div");
    d.textContent = s == null ? "" : String(s);
    return d.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // Trades read low to high (9, 23, 28) — a text sort put 28 before 9.
  function byCode(a, b) {
    var x = parseFloat(a), y = parseFloat(b);
    if (isNaN(x) || isNaN(y)) return String(a).localeCompare(String(b));
    return x - y || String(a).localeCompare(String(b));
  }

  function fmtDate(iso) {
    if (!iso) return "";
    var m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return String(iso);
    var d = new Date(+m[1], +m[2] - 1, +m[3]);
    return d.toLocaleDateString(undefined,
      { month: "short", day: "numeric", year: "numeric" });
  }

  function parseTs(iso) {
    // Postgres timestamptz::text looks like "2026-07-13 10:00:00+00" —
    // V8 needs "T" and a full "+00:00" offset or it returns Invalid Date
    // (which silently killed the plans banner + message times).
    if (!iso) return null;
    var s = String(iso).replace(" ", "T")
      .replace(/([+-]\d{2})$/, "$1:00");
    var d = new Date(s);
    return isNaN(d) ? null : d;
  }

  function fmtDateTime(iso) {
    var d = parseTs(iso);
    if (!d) return "";
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
      ", " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }

  function fmtSize(bytes) {
    var n = Number(bytes);
    if (!n || n <= 0) return "";
    if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + " KB";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }

  function divisionChip(code) {
    // The GC's own label wins (v1.22.5). Only the contractor knows which
    // category system they run — CSI, NAHB, or their own custom names — so the
    // invite now carries the trade names it was sent with, and this page shows
    // what the GC actually meant.
    //
    // This is the fix for a real defect: a contractor on the NAHB set invited
    // a sub to bid "5 Rough Structure" and this function told them "5 Metals",
    // because it resolved every number through the CSI table below. Wrong
    // trade name, to the person about to price it.
    //
    // The CSI table stays as the fallback: invites sent before v1.22.5 carry
    // no labels, and for the CSI companies that is the correct answer anyway.
    var labels = (project && project.division_labels) || {};
    var sent = labels[String(code)];
    if (sent) return "Div " + code + " — " + sent;
    var name = CSI_NAMES[parseInt(code, 10)];
    return name ? ("Div " + code + " — " + name) : ("Div " + code);
  }

  // ----------------------------------------------------------------- boot

  function showError() {
    $("view-loading").hidden = true;
    $("view-app").hidden = true;
    $("view-error").hidden = false;
  }

  function boot() {
    if (!CLOUD.url || !CLOUD.anonKey || !token || token.length < 16) {
      showError();
      return;
    }
    rpc("sub_get_project", { p_token: token }).then(function (data) {
      project = data || {};
      renderHeader();
      renderBidDivisions();
      myBids = Array.isArray(project.my_bids) ? project.my_bids.slice() : [];
      renderPriorBid();
      // v1.22.5 round 7 — an open takeoff request opens the page on Submit
      // Bid, where the banner says what to send.
      if (renderTakeoff()) showTab("bid");
      $("view-loading").hidden = true;
      $("view-app").hidden = false;
      loadPlans();
      startPlansRefresh();
      if (currentTab !== "messages") loadBoard();   // for the New count
    }).catch(function (e) {
      if (e.unauthorized) {
        showError();
      } else {
        // network hiccup, not a dead token — say so and offer a retry
        showError();
        $("error-detail").textContent =
          "We couldn't reach the server just now. Check your connection " +
          "and reload this page — the link itself may be fine.";
      }
    });
  }

  function renderHeader() {
    $("gc-name").textContent = project.gc_name || "your contractor";
    $("project-name").textContent = project.project_name || "Project";
    document.title = (project.project_name || "Bid Portal") + " — Automatic";
    $("due-date").textContent =
      project.due_date ? ("Bids due " + fmtDate(project.due_date)) : "";
    var chips = $("divisions");
    chips.innerHTML = "";
    (project.divisions || []).slice().sort(byCode).forEach(function (code) {
      var span = document.createElement("span");
      span.className = "chip";
      span.textContent = divisionChip(code);
      chips.appendChild(span);
    });
    if (project.welcome_text) {
      $("welcome-text").textContent = project.welcome_text;
      $("welcome-text").hidden = false;
    }
    document.querySelectorAll(".success-gc").forEach(function (el) {
      el.textContent = project.gc_name || "the contractor";
    });
    if (project.status === "declined") $("declined-note").hidden = false;
  }

  // ----------------------------------------------------------------- tabs

  var tabs = { plans: "tab-plans", messages: "tab-messages", bid: "tab-bid" };
  var panes = { plans: "pane-plans", messages: "pane-messages", bid: "pane-bid" };

  function showTab(which) {
    Object.keys(tabs).forEach(function (k) {
      var active = (k === which);
      $(tabs[k]).classList.toggle("active", active);
      $(tabs[k]).setAttribute("aria-selected", active ? "true" : "false");
      $(panes[k]).hidden = !active;
    });
    currentTab = which;
    if (boardPosts.length) updateNewCount();
    document.body.classList.toggle("board-open", which === "messages");
    if (which === "messages") {
      loadBoard();
      if (!msgTimer) msgTimer = setInterval(function () {
        if (!document.hidden) loadBoard();
      }, 60000);
    } else if (msgTimer) {
      clearInterval(msgTimer);
      msgTimer = null;
    }
  }
  var currentTab = "plans";

  $("tab-plans").addEventListener("click", function () { showTab("plans"); });
  $("tab-messages").addEventListener("click", function () { showTab("messages"); });
  $("tab-bid").addEventListener("click", function () { showTab("bid"); });

  // ---------------------------------------------------------------- plans

  // v1.22.5 round 4 — the plans list must never go stale on an open page.
  // Listing a plan is what grants the page 15 minutes to download it
  // (sub_list_plans -> _fnd_mint_grant), and the GC can publish or pull a
  // sheet at any time. The page used to list once at load, so after a quarter
  // of an hour — or after the GC changed what is public — a click failed
  // until the sub re-opened the email. Aaron: "we cant just have the refresh
  // work, instead of sub having to." So: re-list when the page comes back
  // into view, every few minutes while it is open, before opening anything
  // from a list older than PLANS_STALE_MS, and once more if an open fails.
  var PLANS_STALE_MS = 10 * 60 * 1000;
  var PLANS_POLL_MS = 3 * 60 * 1000;
  var plansLoadedAt = 0;
  var plansTimer = null;

  function loadPlans() {
    return rpc("sub_list_plans", { p_token: token }).then(function (plans) {
      plans = Array.isArray(plans) ? plans : [];
      plansLoadedAt = Date.now();
      var list = $("plans-list");
      list.innerHTML = "";
      $("plans-empty").hidden = plans.length > 0;
      plans.forEach(function (p) {
        var row = document.createElement("div");
        row.className = "plan-row";
        // v1.16.2 — drawing revision + plan date lead the meta line
        // ("Rev 2 — Jul 1, 2026"). Older rows without a rev just skip it.
        var rev = (p.rev == null) ? "" :
          ("Rev " + p.rev + (p.plan_date ? " — " + fmtDate(p.plan_date) : ""));
        var meta = [rev, fmtSize(p.size_bytes), fmtDate(p.uploaded_at)]
          .filter(Boolean).join(" · ");
        row.innerHTML =
          '<div class="plan-info">' +
          '<p class="plan-name">' + esc(p.filename) + "</p>" +
          '<p class="plan-meta">' + esc(meta) + "</p></div>" +
          '<div class="plan-actions">' +
          '<button class="btn btn-outline" data-act="view">View</button>' +
          '<button class="btn btn-outline" data-act="dl">Download</button></div>';
        row.querySelector('[data-act="view"]').addEventListener("click", function () {
          openPlan(p, false, this);
        });
        row.querySelector('[data-act="dl"]').addEventListener("click", function () {
          openPlan(p, true, this);
        });
        list.appendChild(row);
      });
      maybeShowPlansBanner();
      storeSet("lastVisit", new Date().toISOString());
      return plans;
    }).catch(function () {
      $("plans-empty").textContent =
        "Couldn't load the plans list — check your connection and reload.";
      $("plans-empty").hidden = false;
      return null;
    });
  }

  function startPlansRefresh() {
    if (!plansTimer) plansTimer = setInterval(function () {
      if (!document.hidden) loadPlans();
    }, PLANS_POLL_MS);
  }

  document.addEventListener("visibilitychange", function () {
    if (!document.hidden && currentTab === "messages") loadBoard();
    if (!document.hidden && plansLoadedAt &&
        Date.now() - plansLoadedAt > 30 * 1000) {
      loadPlans();
    }
  });

  // The row as the portal lists it NOW — the same sheet may have a new path
  // (a new Rev) since the list on screen was drawn.
  function currentPlan(p, plans) {
    var found = null;
    (plans || []).forEach(function (q) {
      if (!found && q.filename === p.filename) found = q;
    });
    return found;
  }

  function maybeShowPlansBanner() {
    // Yellow "plans changed" banner. plans_updated_at is set by the GC app
    // starting at v1.16.2 — until then this stays dormant.
    var updated = parseTs(project && project.plans_updated_at);
    var last = parseTs(storeGet("lastVisit"));
    if (!updated || !last) return;
    if (updated > last) {
      $("plans-updated-date").textContent =
        fmtDate(project.plans_updated_at);
      $("plans-banner").hidden = false;
    }
  }

  function openPlan(p, download, btn) {
    var original = btn.textContent;
    btn.textContent = "…";
    btn.disabled = true;
    var gone = false;
    var fresh = (Date.now() - plansLoadedAt < PLANS_STALE_MS)
      ? Promise.resolve(p)
      : loadPlans().then(function (plans) {
          return plans ? currentPlan(p, plans) : p;
        });
    fresh.then(function (row) {
      if (!row) { gone = true; throw new Error("gone"); }
      return fetchFile(row.bucket || "plans", row.path).catch(function () {
        // One quiet retry through a fresh list: the grant may have run out,
        // or the GC may have replaced the sheet since this list was drawn.
        return loadPlans().then(function (plans) {
          var again = plans ? currentPlan(p, plans) : null;
          if (!again) { gone = true; throw new Error("gone"); }
          return fetchFile(again.bucket || "plans", again.path);
        });
      });
    }).then(function (blob) {
      var url = URL.createObjectURL(
        new Blob([blob], { type: "application/pdf" }));
      if (download) {
        var a = document.createElement("a");
        a.href = url;
        a.download = p.filename || "plan.pdf";
        document.body.appendChild(a);
        a.click();
        a.remove();
      } else {
        var win = window.open(url, "_blank");
        if (!win) {
          // popup blocked (common on phones) — fall back to download
          var a2 = document.createElement("a");
          a2.href = url;
          a2.download = p.filename || "plan.pdf";
          document.body.appendChild(a2);
          a2.click();
          a2.remove();
        }
      }
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
    }).catch(function () {
      alert(gone
        ? "That sheet is no longer shared — the plans list has been updated."
        : "Couldn't open that file — check your connection and try again.");
    }).finally(function () {
      btn.textContent = original;
      btn.disabled = false;
    });
  }

  // ------------------------------------------------------------ job board

  // Read-only bulletin board the contractor posts to (sub_list_board).
  // Subs cannot post. Files come with a 15-minute read grant, so — like
  // plans — the list is re-fetched before an open when it is old.
  var BOARD_STALE_MS = 10 * 60 * 1000;
  var boardPosts = [];
  var boardLoadedAt = 0;
  var boardFirstRender = true;
  var boardSeenAt = null;      // last-viewed time read once per page load

  // Short non-reversible hash so the token itself is never stored.
  function tokenHash() {
    var h = 2166136261;
    for (var i = 0; i < token.length; i++) {
      h ^= token.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h.toString(36);
  }
  function boardSeenKey() { return "auto:board:" + tokenHash(); }
  function readSeen() {
    try {
      var v = localStorage.getItem(boardSeenKey());
      var n = v ? parseInt(v, 10) : 0;
      return isNaN(n) ? 0 : n;
    } catch (e) { return 0; }
  }
  function writeSeen(ms) {
    try { localStorage.setItem(boardSeenKey(), String(ms)); } catch (e) { /* blocked */ }
  }

  function postTime(p) {
    var d = parseTs(p.posted_at);
    return d ? d.getTime() : 0;
  }

  function fmtBoardTime(iso) {
    var d = parseTs(iso);
    if (!d) return "";
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
      ", " + d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }

  function isNew(p) { return postTime(p) > boardSeenAt; }

  function updateNewCount() {
    var n = currentTab === "messages" ? 0 : boardPosts.filter(isNew).length;
    var el = $("board-new-count");
    el.textContent = n ? String(n) : "";
    el.hidden = !n;
    el.setAttribute("aria-label", n + " new");
  }

  function postCard(p, pinned) {
    var card = document.createElement("article");
    card.className = "post-card" + (pinned ? " pinned" : "");
    var who = [p.author_name, p.author_company].filter(Boolean).join(" · ");
    var when = fmtBoardTime(p.posted_at) + (p.edited_at ? " · edited" : "");
    card.innerHTML =
      '<div class="post-top">' +
        (p.tag ? '<span class="tag-pill">' + esc(p.tag) + "</span>" : "") +
        (isNew(p) ? '<span class="new-badge">New</span>' : "") +
      "</div>" +
      '<h3 class="post-title">' + esc(p.title) + "</h3>" +
      (p.body ? '<p class="post-body">' + esc(p.body) + "</p>" : "") +
      '<p class="post-meta">' + (who ? esc(who) + "<br>" : "") + esc(when) + "</p>";
    return card;
  }

  function renderBoard(posts) {
    boardPosts = posts;
    // Counts and badges are judged against the time of the PREVIOUS view;
    // the stored time moves up only after what is on screen was drawn.
    if (boardFirstRender) { boardSeenAt = readSeen(); }
    var pinned = posts.filter(function (p) { return p.pinned; });
    var rest = posts.filter(function (p) { return !p.pinned; });
    $("board-empty").hidden = posts.length > 0;
    $("board-error").hidden = true;
    $("board-layout").hidden = posts.length === 0;
    $("board-pinned-wrap").hidden = pinned.length === 0;
    $("board-rest-wrap").hidden = rest.length === 0;
    $("board-rest-h").hidden = pinned.length === 0;   // no "Posts" heading alone
    var gp = $("board-pinned"), gr = $("board-rest");
    gp.innerHTML = ""; gr.innerHTML = "";
    pinned.forEach(function (p) { gp.appendChild(postCard(p, true)); });
    rest.forEach(function (p) { gr.appendChild(postCard(p, false)); });

    var files = [];
    posts.forEach(function (p) {
      (p.files || []).forEach(function (f) {
        files.push({ f: f, t: postTime(p) });
      });
    });
    files.sort(function (a, b) { return b.t - a.t; });
    var fl = $("board-files");
    fl.innerHTML = "";
    $("board-files-empty").hidden = files.length > 0;
    files.forEach(function (x) {
      var f = x.f;
      var meta = [fmtSize(f.size_bytes), x.t ? fmtBoardTime(new Date(x.t).toISOString()) : ""]
        .filter(Boolean).join(" · ");
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "file-row";
      btn.innerHTML = '<span class="plan-name">' + esc(f.filename) + "</span>" +
        '<span class="plan-meta">' + esc(meta) + "</span>";
      btn.addEventListener("click", function () { openBoardFile(f, btn); });
      fl.appendChild(btn);
    });

    updateNewCount();
    boardFirstRender = false;
    // Stamp the view only after the badges were drawn. Later refreshes in
    // the same visit keep the badges (boardSeenAt is not moved) so a post
    // does not lose its "New" while the sub is still looking at it.
    if (currentTab === "messages") writeSeen(Date.now());
  }

  function loadBoard() {
    return rpc("sub_list_board", { p_token: token }).then(function (res) {
      var posts = (res && Array.isArray(res.posts)) ? res.posts : [];
      boardLoadedAt = Date.now();
      renderBoard(posts);
      return posts;
    }).catch(function () {
      if (!boardPosts.length) {
        $("board-error").hidden = false;
        $("board-empty").hidden = true;
      }
      return null;
    });
  }

  function currentBoardFile(f, posts) {
    var found = null;
    (posts || []).forEach(function (p) {
      (p.files || []).forEach(function (q) {
        if (!found && q.file_id === f.file_id) found = q;
      });
    });
    return found;
  }

  function openBoardFile(f, btn) {
    btn.disabled = true;
    var gone = false;
    var win = null;
    // Open the tab inside the click so a popup blocker allows it.
    try { win = window.open("", "_blank"); } catch (e) { win = null; }
    var fresh = (Date.now() - boardLoadedAt < BOARD_STALE_MS)
      ? Promise.resolve(f)
      : loadBoard().then(function (posts) {
          return posts ? currentBoardFile(f, posts) : f;
        });
    fresh.then(function (row) {
      if (!row) { gone = true; throw new Error("gone"); }
      return fetchFile(row.bucket || "board", row.path).catch(function () {
        return loadBoard().then(function (posts) {
          var again = posts ? currentBoardFile(f, posts) : null;
          if (!again) { gone = true; throw new Error("gone"); }
          return fetchFile(again.bucket || "board", again.path);
        });
      });
    }).then(function (blob) {
      var url = URL.createObjectURL(new Blob([blob], { type: "application/pdf" }));
      if (win && !win.closed) {
        win.location.href = url;
      } else {
        var a = document.createElement("a");
        a.href = url;
        a.download = f.filename || "file.pdf";
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
    }).catch(function () {
      if (win && !win.closed) win.close();
      alert(gone
        ? "That file is no longer posted — the Job Board has been updated."
        : "Couldn't open that file — check your connection and try again.");
    }).finally(function () { btn.disabled = false; });
  }

  // ------------------------------------------------------------ submit bid

  // v1.16.3 — the invited trades become checkboxes, each with its own
  // amount box. These feed p_divisions/p_amounts on sub_submit_bid, which
  // the contractor's app turns into pre-answered File Bid sort questions.
  // No invited trades on the token => the plain single amount field stays.
  // The bid date defaults to today in the SUB's own time zone (toISOString
  // would be UTC, which is tomorrow for a US evening).
  function todayIso() {
    var d = new Date();
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  // v1.22.5 round 5 — the amount box takes a NUMBER and nothing else.
  // Aaron: *"only accept digits, no commas dollar sign or anything stright
  // numbers 125000"*, with the commas added as you type and ".00" added when
  // you leave the box unless you typed the "." yourself. The contractor's app
  // names the filed bid from this number, and a free-text box let "25k" file
  // as $25.00 and "25,000 - 30,000" as $2,500,030,000.00.
  var MONEY_MAX_DIGITS = 12;

  function moneyShape(raw) {
    // Digits and ONE "." survive; at most 2 digits after it.
    var s = String(raw || "").replace(/[^\d.]/g, "");
    var dot = s.indexOf(".");
    var whole = dot < 0 ? s : s.slice(0, dot);
    var cents = dot < 0 ? null : s.slice(dot + 1).replace(/\./g, "").slice(0, 2);
    whole = whole.replace(/^0+(?=\d)/, "").slice(0, MONEY_MAX_DIGITS);
    var grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    if (cents === null) return grouped;
    return (grouped || "0") + "." + cents;
  }

  function attachMoney(input) {
    if (!input) return;
    input.setAttribute("inputmode", "decimal");
    // Anything typed or pasted that is not a plain number is refused whole,
    // never stripped down to its digits: "25,000 - 30,000" must not become
    // 2,500,030,000 and "25k" must not become 25. A leading "$" and spaces
    // are the only things let go, so a pasted "$ 125,000" still works.
    var plain = function (t) {
      return /^[\d.,]*$/.test(String(t || "").trim().replace(/^\$\s*/, ""));
    };
    input.addEventListener("beforeinput", function (ev) {
      if (ev.inputType === "insertText" && ev.data != null && !plain(ev.data)) {
        ev.preventDefault();
      }
    });
    input.addEventListener("paste", function (ev) {
      var t = (ev.clipboardData || window.clipboardData);
      t = t ? t.getData("text") : "";
      if (!plain(t)) {
        ev.preventDefault();
        return;
      }
      ev.preventDefault();
      var clean = String(t).trim().replace(/^\$\s*/, "");
      var a = input.selectionStart, b = input.selectionEnd;
      if (a == null) { a = b = input.value.length; }
      input.value = input.value.slice(0, a) + clean + input.value.slice(b);
      try { input.setSelectionRange(a + clean.length, a + clean.length); } catch (e) { /* ignore */ }
      input.dispatchEvent(new Event("input"));
    });
    input.addEventListener("input", function () {
      var before = input.value;
      var caret = input.selectionStart == null ? before.length : input.selectionStart;
      // Where the caret sits, counted in characters that survive (digits and
      // the "."), so a comma appearing ahead of it does not shove it along.
      var keep = before.slice(0, caret).replace(/[^\d.]/g, "").length;
      var after = moneyShape(before);
      if (after === before) return;
      input.value = after;
      var pos = 0, seen = 0;
      while (pos < after.length && seen < keep) {
        if (/[\d.]/.test(after[pos])) seen++;
        pos++;
      }
      try { input.setSelectionRange(pos, pos); } catch (e) { /* not focused */ }
    });
    input.addEventListener("blur", function () {
      var v = moneyShape(input.value);
      if (!/\d/.test(v)) { input.value = ""; return; }
      if (v.indexOf(".") < 0) v += ".00";
      else if (/\.$/.test(v)) v += "00";
      input.value = v;
    });
  }

  // What the box holds once the ".00" rule has run — Submit can be clicked
  // straight from the box, before its blur has fired.
  function finishMoney(input) {
    if (!input) return "";
    var v = moneyShape(input.value);
    if (!/\d/.test(v)) return "";
    if (v.indexOf(".") < 0) v += ".00";
    else if (/\.$/.test(v)) v += "00";
    return v;
  }

  function isMoney(t) {
    return /^\d{1,3}(,\d{3})*(\.\d{1,2})?$/.test(String(t || "").trim()) &&
      /[1-9]/.test(String(t));
  }

  // The bid date must be a real one within ten years either side of today —
  // "0026" or "2099" is a slip of the keyboard, and it becomes the date in
  // the filed bid's name.
  var DATE_SPAN_YEARS = 10;
  function dateBounds() {
    var now = new Date();
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    var mmdd = "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
    return { min: (now.getFullYear() - DATE_SPAN_YEARS) + mmdd,
             max: (now.getFullYear() + DATE_SPAN_YEARS) + mmdd };
  }

  // v1.22.5 round 7 — the contractor asked for a takeoff and is waiting on
  // a revised bid. project.takeoff is {items, division, due, requested_at}
  // or {} (none open). Returns true when the banner is shown.
  function renderTakeoff() {
    var t = (project && project.takeoff) || {};
    var items = Array.isArray(t.items) ? t.items : [];
    var banner = $("takeoff-banner");
    if (!banner) return false;
    if (!items.length) { banner.hidden = true; return false; }
    $("takeoff-when").textContent = t.requested_at
      ? "· " + fmtDate(String(t.requested_at).slice(0, 10)) : "";
    var where = t.division ? divisionChip(t.division) : "";
    var due = t.due ? "Needed by " + fmtDate(t.due) : "";
    $("takeoff-where").textContent = [where, due].filter(Boolean).join(" — ");
    var list = $("takeoff-items");
    list.innerHTML = "";
    items.slice(0, 60).forEach(function (it) {
      var text = [it && it.amount, it && it.desc]
        .map(function (x) { return String(x || "").trim(); })
        .filter(Boolean).join(" ");
      if (!text) return;
      var li = document.createElement("li");
      li.textContent = text;
      list.appendChild(li);
    });
    banner.hidden = false;
    return true;
  }

  function renderBidDivisions() {
    var codes = ((project && project.divisions) || []).slice().sort(byCode);
    if (!codes.length) return;
    $("bid-amount-single").hidden = true;
    $("bid-divisions-field").hidden = false;
    var list = $("bid-divisions");
    list.innerHTML = "";
    codes.forEach(function (code) {
      var row = document.createElement("div");
      row.className = "division-row";
      var safe = esc(String(code));
      row.innerHTML =
        '<label class="division-check">' +
        '<input type="checkbox" checked data-code="' + safe + '"> ' +
        esc(divisionChip(code)) + "</label>" +
        '<input type="text" inputmode="decimal" class="division-amount" ' +
        'placeholder="e.g. 125000" maxlength="20" data-code="' +
        safe + '">';
      var box = row.querySelector("input[type=checkbox]");
      var amount = row.querySelector(".division-amount");
      attachMoney(amount);
      box.addEventListener("change", function () {
        amount.disabled = !box.checked;
        row.classList.toggle("off", !box.checked);
      });
      list.appendChild(row);
    });
  }

  // ---- earlier bids from this invite (sub_get_project.my_bids) ----
  var myBids = [];
  function usDate(iso) {
    var m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return "";
    return new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString("en-US",
      { month: "short", day: "numeric", year: "numeric" });
  }
  function bidWhen(b) { return usDate(b && (b.submitted_at || b.bid_date)); }  // the day it was SENT
  function renderPriorBid() {
    var box = $("prior-bid-note");
    if (!box) return;
    if (!myBids.length) { box.hidden = true; box.textContent = ""; return; }
    var b = myBids[0] || {};
    var t = "You sent a bid on " + (bidWhen(b) || "an earlier date") +
      (b.filename ? " (" + b.filename + ")" : "") +
      ". Sending a new bid replaces your earlier one for the same trade.";
    if (myBids.length > 1) t += " \u00b7 " + myBids.length + " bids sent so far";
    box.textContent = t;
    box.hidden = false;
  }

  // ---- add-ons: priced separately, the contractor decides ----
  var ADDON_MAX = 20;
  function tickedCodes() {
    var out = [];
    document.querySelectorAll("#bid-divisions .division-row input[type=checkbox]")
      .forEach(function (b) { if (b.checked) out.push(b.getAttribute("data-code")); });
    return out;
  }
  function refreshAddonDivisions() {
    var codes = tickedCodes();
    document.querySelectorAll("#addon-list .addon-row").forEach(function (row) {
      var sel = row.querySelector(".addon-div");
      var prev = sel.value;
      sel.innerHTML = "";
      codes.forEach(function (code) {
        var o = document.createElement("option");
        o.value = code;
        o.textContent = divisionChip(code);
        sel.appendChild(o);
      });
      if (codes.indexOf(prev) >= 0) sel.value = prev;
      sel.hidden = codes.length < 2;
    });
  }
  function refreshAddonButton() {
    var n = document.querySelectorAll("#addon-list .addon-row").length;
    $("addon-add").hidden = n >= ADDON_MAX;
  }
  function addAddonRow() {
    if (document.querySelectorAll("#addon-list .addon-row").length >= ADDON_MAX) return;
    var row = document.createElement("div");
    row.className = "addon-row";
    row.innerHTML =
      '<input type="text" class="addon-desc" maxlength="120" ' +
      'placeholder="What is it? e.g. Extra coat of paint" aria-label="Add-on description">' +
      '<input type="text" inputmode="decimal" class="addon-amount" maxlength="20" ' +
      'placeholder="e.g. 2500" aria-label="Add-on amount">' +
      '<select class="addon-div" aria-label="Which trade" hidden></select>' +
      '<button type="button" class="btn btn-outline addon-del" aria-label="Remove add-on">\u2715</button>';
    attachMoney(row.querySelector(".addon-amount"));
    row.querySelector(".addon-del").addEventListener("click", function () {
      row.remove();
      refreshAddonButton();
    });
    $("addon-list").appendChild(row);
    refreshAddonDivisions();
    refreshAddonButton();
  }
  $("addon-add").addEventListener("click", addAddonRow);
  document.addEventListener("change", function (ev) {
    if (ev.target && ev.target.matches && ev.target.matches("#bid-divisions input[type=checkbox]")) {
      refreshAddonDivisions();
    }
  });

  // -> {items: [...], problem: ""}
  function collectAddons() {
    var items = [], problem = "";
    var rows = document.querySelectorAll("#addon-list .addon-row");
    var codes = tickedCodes();
    for (var i = 0; i < rows.length; i++) {
      var desc = rows[i].querySelector(".addon-desc").value.trim();
      var amtBox = rows[i].querySelector(".addon-amount");
      var amt = finishMoney(amtBox);
      if (!desc && !amtBox.value.trim()) continue;
      if (!desc) { problem = "Add-on " + (i + 1) + ": say what it is."; break; }
      if (!isMoney(amt)) {
        problem = "Add-on \u201c" + desc.slice(0, 40) +
          "\u201d needs an amount as a number \u2014 e.g. 2500.";
        break;
      }
      var sel = rows[i].querySelector(".addon-div");
      var div = codes.length > 1 ? sel.value : (codes[0] || "");
      items.push({ description: desc.slice(0, 120), amount: amt, division: div });
    }
    return { items: items, problem: problem };
  }

  function collectBidAnswers() {
    // -> {divisions: [...], amounts: {...}, amount_text: "..."} for the RPC.
    var out = { divisions: [], amounts: {}, amount_text: "",
                bid_date: ($("bid-date").value || "").trim() };
    var rows = document.querySelectorAll("#bid-divisions .division-row");
    if (!rows.length) {
      out.amount_text = finishMoney($("bid-amount"));
      return out;
    }
    rows.forEach(function (row) {
      var box = row.querySelector("input[type=checkbox]");
      if (!box || !box.checked) return;
      var code = box.getAttribute("data-code");
      out.divisions.push(code);
      var amount = finishMoney(row.querySelector(".division-amount"));
      if (amount) out.amounts[code] = amount;
    });
    // amount_text mirrors the single amount when exactly one trade is
    // checked, so anything reading the old column still sees the number.
    if (out.divisions.length === 1) {
      out.amount_text = out.amounts[out.divisions[0]] || "";
    }
    return out;
  }

  // v1.22.5 — the contractor's app now files a portal bid straight into the
  // project under the division(s) picked here, named with the amount typed
  // here. So both are required: a trade, and a price for each trade ticked.
  // Returns the message to show, or "" when the answers are complete.
  function bidAnswersProblem(answers) {
    var rows = document.querySelectorAll("#bid-divisions .division-row");
    // v1.22.5 round 4 — the bid date is File Bid's fourth question.
    if (!/^\d{4}-\d{2}-\d{2}$/.test(answers.bid_date || "")) {
      return "Enter the date on your bid.";
    }
    var span = dateBounds();
    if (answers.bid_date < span.min || answers.bid_date > span.max) {
      return "Check the date on your bid — it should be within " +
        DATE_SPAN_YEARS + " years of today.";
    }
    if (!rows.length) {
      return isMoney(answers.amount_text) ? "" :
        "Enter your bid amount as a number — e.g. 125000.";
    }
    if (!answers.divisions.length) {
      return "Tick at least one trade this bid covers.";
    }
    for (var i = 0; i < answers.divisions.length; i++) {
      if (!isMoney(answers.amounts[answers.divisions[i]])) {
        return "Enter an amount for " +
          divisionChip(answers.divisions[i]) + " as a number — e.g. 125000.";
      }
    }
    return "";
  }

  function setFile(file) {
    $("file-error").hidden = true;
    // The name decides: the server refuses any bid whose name does not end
    // in .pdf, so accepting one here only moved the refusal to Send.
    var isPdf = file && /\.pdf$/i.test(file.name || "");
    if (!isPdf) {
      $("file-error").textContent = "Bids must be a PDF file.";
      $("file-error").hidden = false;
      return;
    }
    if (file.size > MAX_BID_BYTES) {
      $("file-error").textContent =
        "That file is " + fmtSize(file.size) + " — the limit is 25 MB. " +
        "Try flattening or re-exporting the PDF at a smaller size.";
      $("file-error").hidden = false;
      return;
    }
    chosenFile = file;
    $("file-chosen").textContent =
      file.name + " (" + (fmtSize(file.size) || "small") + ")";
    $("file-chosen").hidden = false;
    $("submit-bid").disabled = false;
  }

  $("choose-file").addEventListener("click", function () {
    $("file-input").click();
  });
  $("file-input").addEventListener("change", function () {
    if (this.files && this.files[0]) setFile(this.files[0]);
  });

  var dz = $("dropzone");
  ["dragenter", "dragover"].forEach(function (evName) {
    dz.addEventListener(evName, function (ev) {
      ev.preventDefault();
      dz.classList.add("dragover");
    });
  });
  ["dragleave", "drop"].forEach(function (evName) {
    dz.addEventListener(evName, function (ev) {
      ev.preventDefault();
      dz.classList.remove("dragover");
    });
  });
  dz.addEventListener("drop", function (ev) {
    var f = ev.dataTransfer && ev.dataTransfer.files &&
      ev.dataTransfer.files[0];
    if (f) setFile(f);
  });

  function showBidView(id) {
    ["bid-form-view", "bid-sending-view", "bid-success-view", "declined-view"]
      .forEach(function (v) { $(v).hidden = (v !== id); });
  }

  $("submit-bid").addEventListener("click", function () {
    if (!chosenFile) return;
    $("submit-error").hidden = true;
    var problem = bidAnswersProblem(collectBidAnswers());
    if (problem) {
      $("submit-error").textContent = problem;
      $("submit-error").hidden = false;
      return;
    }
    var addonCheck = collectAddons();
    if (addonCheck.problem) {
      $("submit-error").textContent = addonCheck.problem;
      $("submit-error").hidden = false;
      return;
    }
    if (myBids.length &&
        !window.confirm("This replaces the bid you sent on " +
          (bidWhen(myBids[0]) || "an earlier date") + ". Send the new bid?")) {
      return;
    }
    var addons = addonCheck.items;
    showBidView("bid-sending-view");
    $("sending-status").textContent = "Sending your bid…";
    var storage = null;
    rpc("sub_request_bid_upload",
      { p_token: token, p_filename: chosenFile.name }
    ).then(function (grant) {
      if (!grant || !grant.path) throw new Error("no upload window");
      storage = grant;
      $("sending-status").textContent = "Uploading " + chosenFile.name + "…";
      return uploadFile(grant.bucket || "bids", grant.path, chosenFile);
    }).then(function () {
      $("sending-status").textContent = "Recording your bid…";
      var answers = collectBidAnswers();
      var params = {
        p_token: token,
        p_storage_path: storage.path,
        p_filename: chosenFile.name,
        p_amount_text: answers.amount_text,
        p_note: $("bid-note").value.trim(),
        p_divisions: answers.divisions,
        p_amounts: answers.amounts,
        p_bid_date: answers.bid_date
      };
      // Older backends do not know p_addons — send it only when used.
      if (addons.length) params.p_addons = addons;
      return rpc("sub_submit_bid", params).then(function (r) {
        myBids.unshift({ filename: chosenFile.name,
          submitted_at: new Date().toISOString(),
          bid_date: answers.bid_date, divisions: answers.divisions });
        return r;
      });
    }).then(function () {
      $("addon-list").innerHTML = "";
      refreshAddonButton();
      renderPriorBid();
      showBidView("bid-success-view");
    }).catch(function (e) {
      showBidView("bid-form-view");
      var said = String((e && e.message) || "");
      $("submit-error").textContent = e.unauthorized
        ? "This link is no longer active — reply to the invitation email instead."
        : /pdf/i.test(said)
          ? "Bids must be a PDF file — choose the PDF of your bid."
          : /HTTP 413|too large|payload/i.test(said)
            ? "That file is too large to send — try re-exporting the PDF " +
              "at a smaller size."
            : "Sending failed — check your connection and try again. " +
              "Your file is still selected.";
      $("submit-error").hidden = false;
    });
  });

  $("submit-another").addEventListener("click", function () {
    chosenFile = null;
    $("file-input").value = "";
    $("file-chosen").hidden = true;
    $("submit-bid").disabled = true;
    showBidView("bid-form-view");
  });

  // decline flow
  $("decline-link").addEventListener("click", function (ev) {
    ev.preventDefault();
    $("decline-form").hidden = false;
    $("decline-reason").focus();
  });
  $("decline-cancel").addEventListener("click", function () {
    $("decline-form").hidden = true;
  });
  $("decline-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    rpc("sub_decline", {
      p_token: token,
      p_reason: $("decline-reason").value.trim()
    }).then(function () {
      showBidView("declined-view");
    }).catch(function () {
      alert("Couldn't send that — check your connection and try again.");
    });
  });
  $("declined-bid-anyway").addEventListener("click", function () {
    $("declined-note").hidden = false;
    showBidView("bid-form-view");
  });

  attachMoney($("bid-amount"));
  // After DATE_SPAN_YEARS is assigned (a `var` is hoisted but empty above it).
  if ($("bid-date")) {
    if (!$("bid-date").value) $("bid-date").value = todayIso();
    var bounds = dateBounds();
    $("bid-date").min = bounds.min;
    $("bid-date").max = bounds.max;
  }

  boot();
})();
