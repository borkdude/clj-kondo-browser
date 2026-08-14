# clj-kondo-browser

Renders a Clojure codebase as one static HTML page where every symbol is a
link. Navigation comes from clj-kondo analysis, so it is scope aware. A local
named `config` is not the var named `config`, and a symbol inside a string is
not a usage.

## Build

```
bb build.clj [project-root]
```

Defaults to `~/dev/clj-kondo`. Needs `bb` and a JVM, and a `deps.edn` in the
project. The classpath comes from deps.clj, which ships with bb, and clj-kondo
runs as a pod, so neither the clojure CLI nor a clj-kondo binary has to be
installed. Writes `out/index.html`, which needs no server: sources, analysis
and viewer are in the one file.

The classpath comes from `clojure -Spath`, so dependencies are included. A call
to `cheshire.core/generate-string` links into the cheshire source. Project
directories come first in the tree, jar sources sit under a collapsed
`dependencies` node, one directory per artifact. For clj-kondo itself that is
244 files and 7.8MB.

## In the page

- Click a symbol to go to its definition. Its references are listed beside it,
  grouped by file.
- Locals show the lines their scope covers. Every occurrence is highlighted.
- Keywords list their occurrences across the codebase.
- Hover for namespace, signature and docstring.
- `Cmd+K` or `/` searches files, vars and namespaces by name. Three characters
  or more also searches the source text.

Special forms such as `if` and `do`, and vars defined in Java such as `*out*`,
stay plain. There is no Clojure source to link to.

## URLs

The fragment holds the whole view:

```
#src/clj_kondo/core.clj:L25!v4995
```

File, line, selected symbol. Symbol groups are `v` var, `e` external var, `l`
local, `n` namespace, `w` keyword. Every symbol, line number, tree entry,
reference and search result is an `<a href>` to such a fragment, so back,
forward, open in new tab and copy link work. `hashchange` is the only entry
point for navigation.

## GitHub Pages

`.github/workflows/pages.yml` checks out the target project, builds the page
and deploys it. Set the repository to deploy Pages from GitHub Actions, and
change `TARGET_REPO` in the workflow to browse another project.

## Implementation

`build.clj` loads the clj-kondo pod, pinned in the script, and runs it over
every classpath entry with `:analysis {:locals true :arglists true :keywords
true}`. Bump that version to lint with a newer clj-kondo. Each symbol is interned once into a
table. Each occurrence becomes `[row col end-col kind target]`, where kind is
one of var def, var use, external var use, local def, local use, namespace def,
namespace use, keyword.

Sources are read from the classpath directories and jars, keyed by the name
clj-kondo reports. That name is the entry string it was given: pass `src` and
files come back as `src/clj_kondo/core.clj`. When two entries hold the same
name the first wins, as it does at runtime.

Three kinds of occurrence are dropped. Ones without a position, such as `deref`
behind `@`. Ones whose range does not spell the name, which is what a usage
introduced by macroexpansion looks like. Ones that overlap a higher priority
occurrence, such as the keyword clj-kondo reports for a `:keys` binding.

`app.js` builds the usage index at load, merges the occurrences with a lexical
pass for strings, comments, numbers and delimiters, and renders only the lines
on screen. A 4700 line file costs the same as a small one. The browser's own
find sees only those lines, which is why the palette searches source text.

The page carries no charset declaration of its own, so the output is ASCII. The
JSON is generated with `:escape-non-ascii` and the viewer writes non-ASCII
characters as escapes or HTML entities.
