# clj-kondo-browser

This project is a viewer for Clojure codebases, built with clj-kondo.
It renders a static HTML page with the source code, and every symbol is a link to its definition and usages. It is scope aware, so local variables are linked only within their scope.

> ⚠️ **WARNING**: prototype written with help of LLM.

## Build

```
bb build.clj [project-root]
```
