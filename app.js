/* Static code browser. All navigation data comes from clj-kondo analysis that
   was baked into the page at build time; nothing is fetched at runtime. */
(function () {
  "use strict";

  var D = JSON.parse(document.getElementById("data").textContent);

  // kind codes, mirroring build.clj: 0 var def, 1 var use, 2 external var use,
  // 3 local def, 4 local use, 5 ns def, 6 ns use, 7 keyword
  var EXT_USE = 2;
  // symbol group per kind: definitions and usages of one thing share a group
  var GROUP = ["v", "v", "e", "l", "l", "n", "n", "w"];
  var IS_DEF = {0: 1, 3: 1, 5: 1};

  var el = {
    tree: document.getElementById("tree"),
    treeFilter: document.getElementById("tree-filter"),
    layout: document.getElementById("layout"),
    crumbs: document.getElementById("crumbs"),
    filemeta: document.getElementById("filemeta"),
    codewrap: document.getElementById("codewrap"),
    code: document.getElementById("code"),
    panel: document.getElementById("panel"),
    overlay: document.getElementById("overlay"),
    palInput: document.getElementById("pal-input"),
    palResults: document.getElementById("pal-results"),
    tip: document.getElementById("tip"),
    theme: document.getElementById("theme"),
    repoSub: document.getElementById("repo-sub")
  };

  // ------------------------------------------------------------- indexing

  var uses = {v: new Map(), e: new Map(), l: new Map(), n: new Map(), w: new Map()};
  var fileByPath = new Map();
  var varsByFile = new Map();

  D.files.forEach(function (f, fi) {
    fileByPath.set(f.p, fi);
    for (var i = 0; i < f.o.length; i++) {
      var o = f.o[i];               // [row, col, endCol, kind, target]
      var m = uses[GROUP[o[3]]];
      var a = m.get(o[4]);
      if (!a) { a = []; m.set(o[4], a); }
      a.push([fi, o[0], o[1], o[2], o[3]]);
    }
  });

  D.vars.forEach(function (v, i) {
    var a = varsByFile.get(v[2]);
    if (!a) { a = []; varsByFile.set(v[2], a); }
    a.push(i);
  });
  varsByFile.forEach(function (a) { a.sort(function (x, y) { return D.vars[x][3] - D.vars[y][3]; }); });

  var lineCache = new Map();
  function lines(fi) {
    var ls = lineCache.get(fi);
    if (!ls) { ls = D.files[fi].s.split("\n"); lineCache.set(fi, ls); }
    return ls;
  }
  function lineText(fi, row) { return lines(fi)[row - 1] || ""; }

  // -------------------------------------------------------- highlighting

  var STOP = /[\s()\[\]{}"'`~@^,;]/;

  // Lexical pass for the things the analysis does not cover: strings,
  // comments, numbers, char literals, delimiters.
  function baseTokens(src) {
    var out = [], i = 0, n = src.length, ch, j;
    while (i < n) {
      ch = src[i];
      if (ch === ";") {
        j = i; while (j < n && src[j] !== "\n") j++;
        out.push([i, j, "c-comment"]); i = j;
      } else if (ch === '"') {
        j = i + 1;
        while (j < n) { if (src[j] === "\\") j += 2; else if (src[j] === '"') { j++; break; } else j++; }
        out.push([i, j, "c-string"]); i = j;
      } else if (ch === "#" && src[i + 1] === '"') {
        j = i + 2;
        while (j < n) { if (src[j] === "\\") j += 2; else if (src[j] === '"') { j++; break; } else j++; }
        out.push([i, j, "c-regex"]); i = j;
      } else if (ch === "\\") {
        j = i + 2;
        while (j < n && !STOP.test(src[j])) j++;
        out.push([i, j, "c-char"]); i = j;
      } else if (ch >= "0" && ch <= "9") {
        j = i + 1; while (j < n && !STOP.test(src[j])) j++;
        out.push([i, j, "c-num"]); i = j;
      } else if ("()[]{}".indexOf(ch) >= 0) {
        out.push([i, i + 1, "c-paren"]); i++;
      } else if (ch === ":") {
        j = i + 1; while (j < n && !STOP.test(src[j])) j++;
        out.push([i, j, "c-kw"]); i = j;
      } else {
        i++;
      }
    }
    return out;
  }

  function esc(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function lineStarts(src) {
    var starts = [0];
    for (var i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
    return starts;
  }

  function extIsCore(id) {
    var ns = D.exts[id][0];
    return ns === "clojure.core" || ns === "cljs.core";
  }

  var modelCache = new Map();

  // Per file: every line as a list of [text, class, kind, target] pieces. The
  // view renders only the lines that are on screen, so a 5000 line file costs
  // the same as a 50 line one.
  function fileModel(fi) {
    var cached = modelCache.get(fi);
    if (cached) return cached;

    var src = D.files[fi].s;
    var occ = D.files[fi].o;
    var starts = lineStarts(src);
    var base = baseTokens(src);

    // absolute, non-overlapping spans for every analysed symbol
    var syms = [];
    for (var i = 0; i < occ.length; i++) {
      var o = occ[i];
      var s = starts[o[0] - 1];
      if (s === undefined) continue;
      var cls = "s k" + o[3];
      if (o[3] === EXT_USE && !extIsCore(o[4])) cls += " other";
      syms.push([s + o[1] - 1, s + o[2] - 1, cls, o[3], o[4]]);
    }

    // merge: analysed symbols win, lexical tokens fill the gaps
    var merged = [], bi = 0, pos = 0;
    function fill(from, to) {
      if (to <= from) return;
      while (bi < base.length && base[bi][1] <= from) bi++;
      var k = bi, p = from;
      while (k < base.length && base[k][0] < to) {
        var b = base[k], bs = Math.max(b[0], from), be = Math.min(b[1], to);
        if (bs > p) merged.push([p, bs, null]);
        if (be > bs) merged.push([bs, be, b[2]]);
        p = be; k++;
      }
      if (p < to) merged.push([p, to, null]);
    }
    for (var si = 0; si < syms.length; si++) {
      fill(pos, syms[si][0]);
      merged.push(syms[si]);
      pos = syms[si][1];
    }
    fill(pos, src.length);

    // cut the merged spans into lines
    var rows = [], cur = [], width = 0, len = 0;
    function endLine() { rows.push(cur); if (len > width) width = len; cur = []; len = 0; }
    for (var mi = 0; mi < merged.length; mi++) {
      var m = merged[mi];
      var parts = src.slice(m[0], m[1]).split("\n");
      for (var pi = 0; pi < parts.length; pi++) {
        if (pi > 0) endLine();
        if (!parts[pi]) continue;
        cur.push(m.length > 3 ? [parts[pi], m[2], m[3], m[4]] : [parts[pi], m[2]]);
        len += parts[pi].length;
      }
    }
    endLine();

    var model = {rows: rows, width: width};
    if (modelCache.size > 8) modelCache.delete(modelCache.keys().next().value);
    modelCache.set(fi, model);
    return model;
  }

  // ------------------------------------------------------------ file tree

  var current = {file: -1, sel: null};

  function buildTree() {
    var root = {dirs: new Map(), files: []};
    D.files.forEach(function (f, fi) {
      // dependency sources hang under one collapsed node, one dir per artifact
      var segs = (f.d ? "dependencies/" + f.p : f.p).split("/");
      var node = root;
      for (var i = 0; i < segs.length - 1; i++) {
        var d = node.dirs.get(segs[i]);
        if (!d) { d = {dirs: new Map(), files: []}; node.dirs.set(segs[i], d); }
        node = d;
      }
      node.files.push({name: segs[segs.length - 1], fi: fi});
    });

    var html = [];
    function walk(node, depth, prefix) {
      node.dirs.forEach(function (d, name) {
        var id = prefix + "/" + name;
        var shut = id === "/dependencies";   // deps start folded away
        html.push('<button class="node dir" data-dir="', esc(id), '" style="padding-left:',
                  8 + depth * 14, 'px"><span class="tw">', shut ? "\u25b8" : "\u25be",
                  '</span><span class="nm">', esc(name), "</span></button>",
                  '<div class="dirbody', shut ? " collapsed" : "", '" data-body="',
                  esc(id), '">');
        walk(d, depth + 1, id);
        html.push("</div>");
      });
      node.files.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
      node.files.forEach(function (f) {
        html.push('<a class="node file" href="', hashFor(D.files[f.fi].p, 0, null),
                  '" data-fi="', f.fi, '" data-path="', esc(D.files[f.fi].p),
                  '" style="padding-left:', 8 + depth * 14 + 12,
                  'px"><span class="dot"></span><span class="nm">', esc(f.name),
                  "</span></a>");
      });
    }
    walk(root, 0, "");
    el.tree.innerHTML = html.join("");
  }

  function markTree() {
    var nodes = el.tree.querySelectorAll(".node.file");
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].classList.toggle("active", +nodes[i].dataset.fi === current.file);
    }
  }

  el.tree.addEventListener("click", function (e) {
    var dir = e.target.closest(".node.dir");
    if (dir) {
      var body = el.tree.querySelector('[data-body="' + CSS.escape(dir.dataset.dir) + '"]');
      var collapsed = body.classList.toggle("collapsed");
      dir.querySelector(".tw").textContent = collapsed ? "\u25b8" : "\u25be";
    }
  });

  el.treeFilter.addEventListener("input", function () {
    var q = el.treeFilter.value.toLowerCase();
    var nodes = el.tree.querySelectorAll(".node.file");
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].style.display = !q || nodes[i].dataset.path.toLowerCase().indexOf(q) >= 0 ? "" : "none";
    }
    var dirs = el.tree.querySelectorAll(".dirbody");
    for (var j = 0; j < dirs.length; j++) if (q) dirs[j].classList.remove("collapsed");
  });

  // ------------------------------------------------------------ rendering

  function nsOfFile(fi) {
    for (var i = 0; i < D.nss.length; i++) if (D.nss[i][1] === fi) return D.nss[i][0];
    return null;
  }

  var LINE_H = 20;          // keep in sync with --code-line
  var OVERSCAN = 30;
  var view = {model: null, start: -1, end: -1, hl: 0};
  var vp = null;
  var charW = 0;

  function charWidth() {
    var s = document.createElement("span");
    s.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
    s.textContent = new Array(101).join("0");
    el.code.appendChild(s);
    var w = s.offsetWidth / 100;
    s.remove();
    return w || 7;
  }

  function rowHtml(spans, row) {
    var path = D.files[current.file].p;
    var buf = ['<div class="row', row === view.hl ? " hl" : "", '" id="L', row,
               '"><a class="ln" href="', hashFor(path, row, current.sel), '">', row,
               '</a><span class="lc">'];
    for (var i = 0; i < spans.length; i++) {
      var s = spans[i];
      if (s[1] === null) { buf.push(esc(s[0])); continue; }
      if (s.length > 2) {
        var g = GROUP[s[2]];
        var sel = current.sel && current.sel.g === g && current.sel.id === s[3];
        buf.push('<a class="', s[1], sel ? " sel" : "", '" href="',
                 symHref(s[2], s[3], path, row), '" data-g="', g,
                 '" data-k="', s[2], '" data-i="', s[3], '">', esc(s[0]), "</a>");
      } else {
        buf.push('<span class="', s[1], '">', esc(s[0]), "</span>");
      }
    }
    buf.push("</span></div>");
    return buf.join("");
  }

  function renderWindow(force) {
    var m = view.model;
    if (!m || !vp) return;
    var top = el.codewrap.scrollTop;
    var h = el.codewrap.clientHeight;
    var first = Math.max(0, Math.floor(top / LINE_H) - OVERSCAN);
    var last = Math.min(m.rows.length, Math.ceil((top + h) / LINE_H) + OVERSCAN);
    if (!force && first === view.start && last === view.end) return;
    view.start = first; view.end = last;
    var out = [];
    for (var i = first; i < last; i++) out.push(rowHtml(m.rows[i], i + 1));
    vp.style.top = first * LINE_H + "px";
    vp.innerHTML = out.join("");
  }

  var rafPending = 0;
  el.codewrap.addEventListener("scroll", function () {
    if (rafPending) return;
    rafPending = requestAnimationFrame(function () { rafPending = 0; renderWindow(false); });
  });
  window.addEventListener("resize", function () { renderWindow(true); });

  // The URL holds the whole view: #<path>:L<row>!<group><id>. Everything
  // clickable is an anchor pointing at one of these, so the browser does the
  // navigating and back/forward, new tab and copy link work by themselves.
  function hashFor(path, row, sel) {
    return "#" + (path || "") + (row ? ":L" + row : "") +
           (sel ? "!" + sel.g + sel.id : "");
  }

  function symHref(kind, target, path, row) {
    var g = GROUP[kind];
    var d = definitionOf(g, target);
    return d ? hashFor(D.files[d.fi].p, d.row, {g: g, id: target})
             // nothing to jump to (external var, keyword): stay put, just select
             : hashFor(path, row, {g: g, id: target});
  }

  function openFile(fi) {
    if (fi !== current.file) {
      current.file = fi;
      var model = fileModel(fi);
      if (!charW) charW = charWidth();
      el.code.innerHTML = '<div class="vp" id="vp"></div>';
      vp = document.getElementById("vp");
      el.code.style.height = model.rows.length * LINE_H + "px";
      el.code.style.width = Math.ceil(80 + model.width * charW) + "px";
      view.model = model; view.start = -1; view.end = -1; view.hl = 0;
      el.codewrap.scrollTop = 0;
      renderWindow(true);
      var segs = D.files[fi].p.split("/");
      el.crumbs.innerHTML = segs.map(function (s, i) {
        return i === segs.length - 1
          ? '<span class="last">' + esc(s) + "</span>"
          : '<span class="seg">' + esc(s) + " / </span>";
      }).join("");
      var ns = nsOfFile(fi);
      el.filemeta.innerHTML = (D.files[fi].d ? '<span class="badge">dependency</span> ' : "") +
        (ns ? '<span class="nsname">' + esc(ns) + "</span> &#183; " : "") +
        lines(fi).length + " lines &#183; " + (varsByFile.get(fi) || []).length + " vars";
      markTree();
    }
  }

  function gotoLine(row) {
    view.hl = row;
    var top = (row - 1) * LINE_H - el.codewrap.clientHeight / 3;
    el.codewrap.scrollTop = Math.max(0, top);
    renderWindow(true);
  }

  // ------------------------------------------------------------ selection

  // Toggles classes on the rows that are already rendered rather than
  // rebuilding them, so the anchor under the pointer survives its own click.
  function applySelection() {
    if (!vp) return;
    var spans = vp.querySelectorAll("a.s");
    for (var i = 0; i < spans.length; i++) {
      var s = spans[i];
      s.classList.toggle("sel", !!current.sel && s.dataset.g === current.sel.g &&
                         +s.dataset.i === current.sel.id);
    }
  }

  // ---------------------------------------------------------------- panel

  function definitionOf(g, id) {
    if (g === "v") {
      var v = D.vars[id];
      return v[2] < 0 ? null : {fi: v[2], row: v[3], col: v[4]};
    }
    if (g === "l") {
      var l = D.locals[id];
      return {fi: l[0], row: l[1], col: l[2]};
    }
    if (g === "n") {
      var n = D.nss[id];
      return n[1] < 0 ? null : {fi: n[1], row: 1, col: 1};
    }
    return null;
  }

  function symbolInfo(g, id) {
    if (g === "v") {
      var v = D.vars[id];
      return {name: v[0] + "/" + v[1], kind: v[7] ? "private var" : "var",
              arglists: v[5], doc: v[6], definedBy: v[8], priv: v[7]};
    }
    if (g === "e") {
      var e = D.exts[id];
      return {name: e[0] + "/" + e[1], kind: "external var", ext: e};
    }
    if (g === "l") {
      var l = D.locals[id];
      return {name: l[3], kind: "local", scope: [l[1], l[4]]};
    }
    if (g === "n") {
      var n = D.nss[id];
      return {name: n[0], kind: n[1] < 0 ? "external namespace" : "namespace"};
    }
    var k = D.kws[id];
    return {name: (k[1] ? "::" : ":") + k[0], kind: "keyword"};
  }

  function refRow(u, isDef) {
    var text = lineText(u[0], u[1]);
    var lead = text.length - text.replace(/^\s+/, "").length;
    var start = Math.max(0, Math.min(lead, u[2] - 1 - 24));
    var pre = text.slice(start, u[2] - 1);
    var mid = text.slice(u[2] - 1, u[3] - 1);
    var post = text.slice(u[3] - 1, u[3] - 1 + 120);
    return ['<a class="ref', isDef ? " isdef" : "", '" href="',
            hashFor(D.files[u[0]].p, u[1], current.sel), '"><span class="rl">', u[1],
            '</span><span class="rt">', esc(pre), "<b>", esc(mid), "</b>",
            esc(post), "</span></a>"].join("");
  }

  function renderPanel() {
    if (!current.sel) { showOutline(); return; }
    var g = current.sel.g, id = current.sel.id;
    var info = symbolInfo(g, id);
    var all = (uses[g].get(id) || []).slice();
    all.sort(function (a, b) { return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]; });
    var defs = all.filter(function (u) { return IS_DEF[u[4]]; });
    var refs = all.filter(function (u) { return !IS_DEF[u[4]]; });

    var h = ['<div class="panelhead"><div class="who"><div class="name">',
             esc(info.name), '</div><div class="kind">', info.kind,
             '</div></div><a class="closebtn" id="panel-close" title="Close (Esc)" href="',
             closeHref(), '">&#10005;</a></div>'];

    var meta = [];
    if (info.priv) meta.push('<span class="badge priv">private</span>');
    if (info.definedBy) meta.push('<span class="badge">' + esc(info.definedBy) + "</span>");
    if (info.scope) meta.push('<span class="badge">scope: lines ' + info.scope[0] + "&#8211;" + info.scope[1] + "</span>");
    if (meta.length) h.push('<div class="section">', meta.join(""), "</div>");

    if (info.arglists && info.arglists.length) {
      var short = info.name.split("/").pop();
      h.push('<div class="section"><h3>Signature</h3><div class="arglists">',
             info.arglists.map(function (a) {
               var args = a.replace(/^\[/, "").replace(/\]$/, "").trim();
               return esc("(" + short + (args ? " " + args : "") + ")");
             }).join("\n"),
             "</div>", info.doc ? '<div class="docstr">' + esc(info.doc) + "</div>" : "", "</div>");
    } else if (info.doc) {
      h.push('<div class="section"><h3>Doc</h3><div class="docstr">', esc(info.doc), "</div></div>");
    }

    if (g === "e") {
      var ns = info.ext[0];
      var link = /^(clojure|cljs)\./.test(ns)
        ? '<a href="https://clojuredocs.org/' + encodeURIComponent(ns) + "/" +
          encodeURIComponent(info.ext[1]) + '" target="_blank" rel="noopener">clojuredocs &#8599;</a>'
        : "";
      h.push('<div class="section"><h3>Definition</h3><div class="empty" style="padding:0">',
             "Outside the indexed sources. ", link, "</div></div>");
    } else if (defs.length) {
      h.push('<div class="section"><h3>Definition</h3></div>');
      var lastFile = -1;
      defs.forEach(function (u) {
        if (u[0] !== lastFile) { h.push('<div class="reffile">', esc(D.files[u[0]].p), "</div>"); lastFile = u[0]; }
        h.push(refRow(u, true));
      });
    }

    h.push('<div class="section"><h3>', refs.length, refs.length === 1 ? " reference" : " references",
           "</h3></div>");
    if (!refs.length) {
      h.push('<div class="empty">No usages found in the indexed sources.</div>');
    } else {
      var lf = -1;
      refs.forEach(function (u) {
        if (u[0] !== lf) { h.push('<div class="reffile">', esc(D.files[u[0]].p), "</div>"); lf = u[0]; }
        h.push(refRow(u, false));
      });
    }
    el.panel.innerHTML = h.join("");
  }

  function showOutline() {
    if (current.file < 0) return;
    var ids = varsByFile.get(current.file) || [];
    var h = ['<div class="panelhead"><div class="who"><div class="name">',
             esc(nsOfFile(current.file) || D.files[current.file].p),
             '</div><div class="kind">file outline</div></div>',
             '<a class="closebtn" id="panel-close" title="Close (Esc)" href="', closeHref(), '">&#10005;</a></div>'];
    if (!ids.length) h.push('<div class="empty">No vars defined in this file.</div>');
    else {
      h.push('<div class="section"><h3>', ids.length, " definitions</h3></div>");
      ids.forEach(function (id) {
        var v = D.vars[id];
        h.push('<a class="ref" href="', hashFor(D.files[v[2]].p, v[3], {g: "v", id: id}),
               '"><span class="rl">', v[3],
               '</span><span class="rt">', esc(v[1]),
               v[7] ? ' <span class="badge priv">private</span>' : "",
               "</span></a>");
      });
    }
    el.panel.innerHTML = h.join("");
  }

  function closeHref() {
    return hashFor(current.file >= 0 ? D.files[current.file].p : "", view.hl, null);
  }

  // -------------------------------------------------------------- tooltip

  var tipTimer = null;
  el.code.addEventListener("mouseover", function (e) {
    var s = e.target.closest(".s");
    if (!s) { hideTip(); return; }
    clearTimeout(tipTimer);
    tipTimer = setTimeout(function () { showTip(s); }, 220);
  });
  el.code.addEventListener("mouseout", function (e) {
    if (e.target.closest(".s")) hideTip();
  });
  function hideTip() { clearTimeout(tipTimer); el.tip.classList.remove("show"); }

  function showTip(s) {
    var g = s.dataset.g, id = +s.dataset.i;
    var info = symbolInfo(g, id);
    var n = (uses[g].get(id) || []).length;
    var h = ['<div class="tname">', esc(info.name), "</div>"];
    if (info.arglists && info.arglists.length) {
      h.push('<div class="targs">', esc(info.arglists.join("\n")), "</div>");
    }
    if (info.doc) h.push('<div class="tdoc">', esc(info.doc.slice(0, 400)), "</div>");
    var d = definitionOf(g, id);
    h.push('<div class="tmeta">', info.kind, " &#183; ", n, " occurrence", n === 1 ? "" : "s",
           d ? " &#183; defined in " + esc(D.files[d.fi].p) + ":" + d.row : "",
           "</div>");
    el.tip.innerHTML = h.join("");
    el.tip.classList.add("show");
    var r = s.getBoundingClientRect();
    var tw = el.tip.offsetWidth, th = el.tip.offsetHeight;
    var left = Math.min(r.left, window.innerWidth - tw - 12);
    var top = r.bottom + 6 + th > window.innerHeight ? r.top - th - 6 : r.bottom + 6;
    el.tip.style.left = Math.max(8, left) + "px";
    el.tip.style.top = Math.max(8, top) + "px";
  }

  // ------------------------------------------------------------- palette

  var searchIndex = [];
  D.files.forEach(function (f, fi) {
    searchIndex.push({t: "file", label: f.p, where: "", fi: fi, row: 1, dep: f.d});
  });
  D.vars.forEach(function (v, i) {
    if (v[2] < 0) return;
    searchIndex.push({t: "var", label: v[1], where: v[0], fi: v[2], row: v[3],
                      sel: ["v", i], dep: D.files[v[2]].d});
  });
  D.nss.forEach(function (n, i) {
    if (n[1] < 0) return;
    searchIndex.push({t: "ns", label: n[0], where: D.files[n[1]].p, fi: n[1], row: 1,
                      sel: ["n", i], dep: D.files[n[1]].d});
  });

  function fuzzy(q, s) {
    // subsequence match; returns [score, positions] or null
    var qi = 0, pos = [], score = 0, prev = -2;
    var ls = s.toLowerCase();
    for (var i = 0; i < ls.length && qi < q.length; i++) {
      if (ls[i] === q[qi]) {
        pos.push(i);
        score += (i === prev + 1 ? 6 : 1) + (i === 0 ? 8 : 0);
        prev = i; qi++;
      }
    }
    if (qi < q.length) return null;
    return [score - s.length * 0.02, pos];
  }

  var palState = {items: [], idx: 0};

  // Only the visible lines of a file are in the DOM, so the browser's own find
  // cannot see the rest. This is the replacement for it.
  function textHits(q, limit) {
    var hits = [];
    for (var fi = 0; fi < D.files.length; fi++) {
      var ls = lines(fi);
      for (var r = 0; r < ls.length; r++) {
        if (ls[r].toLowerCase().indexOf(q) < 0) continue;
        hits.push({t: "text", label: ls[r].trim().slice(0, 120),
                   where: D.files[fi].p + ":" + (r + 1), fi: fi, row: r + 1});
        if (hits.length >= limit) return hits;
      }
    }
    return hits;
  }

  function runSearch() {
    var q = el.palInput.value.trim().toLowerCase();
    var res = [];
    if (!q) {
      res = searchIndex.filter(function (x) { return x.t === "file"; }).slice(0, 40)
        .map(function (x) { return {x: x, pos: []}; });
    } else {
      for (var i = 0; i < searchIndex.length; i++) {
        var m = fuzzy(q, searchIndex[i].label);
        if (m) {
          // the project's own code outranks its dependencies
          res.push({x: searchIndex[i], pos: m[1],
                    s: m[0] + (searchIndex[i].t === "file" ? 1 : 0) -
                       (searchIndex[i].dep ? 4 : 0)});
        }
      }
      res.sort(function (a, b) { return b.s - a.s; });
      res = res.slice(0, 40);
      if (q.length >= 3) {
        res = res.concat(textHits(q, 25).map(function (x) { return {x: x, pos: []}; }));
      }
    }
    palState.items = res;
    palState.idx = 0;
    var h = [];
    res.forEach(function (r, i) {
      var label = r.x.label, out = "", last = 0;
      r.pos.forEach(function (p) {
        out += esc(label.slice(last, p)) + "<b>" + esc(label[p]) + "</b>";
        last = p + 1;
      });
      out += esc(label.slice(last));
      var sel = r.x.sel ? {g: r.x.sel[0], id: r.x.sel[1]} : null;
      h.push('<a class="result', i === 0 ? " on" : "", '" data-i="', i, '" href="',
             hashFor(D.files[r.x.fi].p, r.x.row, sel),
             '"><span class="rkind">', r.x.t, '</span><span class="rname">', out,
             '</span><span class="rwhere">', esc(r.x.where), "</span></a>");
    });
    if (!res.length) h.push('<div class="empty">No matches.</div>');
    el.palResults.innerHTML = h.join("");
  }

  function openPalette() {
    el.overlay.classList.add("open");
    el.palInput.value = "";
    runSearch();
    el.palInput.focus();
  }
  function closePalette() { el.overlay.classList.remove("open"); }

  function chooseResult(i) {
    // hands the keyboard selection to the anchor, so it navigates like a click
    var node = el.palResults.querySelectorAll(".result")[i];
    if (node) node.click();
  }

  function moveSel(delta) {
    var n = palState.items.length;
    if (!n) return;
    palState.idx = (palState.idx + delta + n) % n;
    var nodes = el.palResults.querySelectorAll(".result");
    for (var i = 0; i < nodes.length; i++) nodes[i].classList.toggle("on", i === palState.idx);
    var on = nodes[palState.idx];
    if (on) on.scrollIntoView({block: "nearest"});
  }

  el.palInput.addEventListener("input", runSearch);
  el.palInput.addEventListener("keydown", function (e) {
    if (e.key === "ArrowDown") { e.preventDefault(); moveSel(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); moveSel(-1); }
    else if (e.key === "Enter") { e.preventDefault(); chooseResult(palState.idx); }
    else if (e.key === "Escape") closePalette();
  });
  el.palResults.addEventListener("click", function (e) {
    if (e.target.closest(".result")) closePalette();   // the anchor navigates
  });
  el.overlay.addEventListener("mousedown", function (e) {
    if (e.target === el.overlay) closePalette();
  });
  document.getElementById("searchbtn").addEventListener("click", openPalette);

  document.addEventListener("keydown", function (e) {
    var typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
    if ((e.key === "k" || e.key === "K") && (e.metaKey || e.ctrlKey)) {
      e.preventDefault(); openPalette();
    } else if (e.key === "/" && !typing) {
      e.preventDefault(); openPalette();
    } else if (e.key === "Escape") {
      if (el.overlay.classList.contains("open")) closePalette();
      else if (current.sel) location.hash = closeHref();
    }
  });

  // ---------------------------------------------------------------- theme

  var THEMES = ["system", "light", "dark"];
  var theme = "system";
  try { theme = localStorage.getItem("ckb-theme") || "system"; } catch (_) {}
  function applyTheme() {
    if (theme === "system") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", theme);
    el.theme.textContent = theme === "system" ? "\u25d0 auto" : theme === "light" ? "\u2600 light" : "\u263e dark";
  }
  el.theme.addEventListener("click", function () {
    theme = THEMES[(THEMES.indexOf(theme) + 1) % 3];
    try { localStorage.setItem("ckb-theme", theme); } catch (_) {}
    applyTheme();
  });
  applyTheme();

  // --------------------------------------------------------------- routing

  if ("scrollRestoration" in history) history.scrollRestoration = "manual";

  function applyHash() {
    var h = decodeURIComponent(location.hash.replace(/^#/, ""));
    var m = h.match(/^([^!]*)(?:!([velnw])(\d+))?$/);
    if (!m) return false;
    var lm = m[1].match(/^(.*?)(?::L(\d+))?$/);
    var fi = lm[1] ? fileByPath.get(lm[1]) : current.file;
    if (fi === undefined || fi < 0) return false;
    var row = lm[2] ? +lm[2] : 0;

    // selection first: the rows are built with it applied
    current.sel = m[2] ? {g: m[2], id: +m[3]} : null;
    el.layout.classList.toggle("with-panel", !!current.sel);
    openFile(fi);
    if (row) gotoLine(row); else applySelection();
    if (current.sel) renderPanel(); else showOutline();
    return true;
  }

  window.addEventListener("hashchange", applyHash);

  // An anchor pointing at the hash we are already on fires no hashchange, so
  // clicking the same symbol twice would do nothing.
  document.addEventListener("click", function (e) {
    var a = e.target.closest('a[href^="#"]');
    if (a && a.getAttribute("href") === location.hash) applyHash();
  });

  // ----------------------------------------------------------------- boot

  buildTree();
  document.getElementById("repo-name").textContent = D.repo;
  el.repoSub.textContent = D.files.length + " files \u00b7 " + D.vars.length +
    " vars \u00b7 " + D.locals.length + " locals";

  if (!applyHash()) {
    var start = fileByPath.has("src/clj_kondo/core.clj")
      ? fileByPath.get("src/clj_kondo/core.clj")
      : 0;
    // replace, not push: the landing page should not be a back step
    history.replaceState(null, "", hashFor(D.files[start].p, 0, null));
    applyHash();
  }
})();
