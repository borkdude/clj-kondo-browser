#!/usr/bin/env bb

;; Builds a static, browsable HTML view of a Clojure codebase from clj-kondo
;; analysis. Every var, local, namespace and keyword becomes a clickable span
;; that knows its definition and all of its usages.
;;
;; Usage: bb build.clj [project-root]
;;
;; The whole classpath is analysed, dependencies included, so a call into
;; cheshire or clojure.core links to that source instead of dead-ending.

(require '[babashka.deps :as deps]
         '[babashka.fs :as fs]
         '[babashka.pods :as pods]
         '[cheshire.core :as json]
         '[clojure.string :as str])

(import '[java.util.zip ZipFile])

(pods/load-pod 'clj-kondo/clj-kondo "2026.08.04")
(require '[pod.borkdude.clj-kondo :as clj-kondo])

(def root (fs/expand-home (or (first *command-line-args*) "~/dev/clj-kondo")))
(def here (fs/parent (fs/absolutize *file*)))
(def out-dir (fs/path here "out"))
(def cache-dir (fs/path here ".kondo-cache"))

(def source-ext #"\.clj[cs]?$")

(defn classpath []
  ;; deps.clj ships with bb, so the clojure CLI does not have to be installed
  (let [out (with-out-str (deps/clojure ["-Spath"] {:dir (str root)}))]
    (when (str/blank? out)
      (binding [*out* *err*] (println "could not get the classpath from deps.edn"))
      (System/exit 1))
    ;; absolute: the pod runs from its own directory, and clj-kondo echoes the
    ;; entry string back in every :filename it reports
    (->> (str/split (str/trim out) (re-pattern java.io.File/pathSeparator))
         (remove str/blank?)
         (map #(str (fs/absolutize (fs/path root %))))
         vec)))

(defn analyze [entries]
  (fs/create-dirs (fs/path cache-dir "v1"))
  (let [{:keys [analysis]}
        (clj-kondo/run! {:lint entries
                         :parallel true
                         :cache-dir (str cache-dir)
                         :config {:output {:analysis {:locals true :arglists true
                                                      :keywords true}}}})]
    (when-not analysis
      (binding [*out* *err*] (println "clj-kondo produced no analysis"))
      (System/exit 1))
    analysis))

(defn sources
  "Maps every source file on the classpath to {:src :path :dep}, keyed by the
  name clj-kondo reports for it. Classpath order decides who wins a clash, the
  way it does at runtime."
  [entries]
  (reduce-kv
   (fn [acc order entry]
     (let [dir (fs/absolutize (fs/path root entry))
           abs-root (fs/absolutize root)]
       (cond
         (fs/directory? dir)
         (reduce (fn [acc f]
                   (let [k (str entry "/" (fs/relativize dir f))
                         rel (str (fs/relativize abs-root f))]
                     (if (get acc k)
                       acc
                       (assoc acc k {:src (slurp (fs/file f))
                                     :path (if (str/starts-with? rel "..") (str f) rel)
                                     :order order
                                     :dep false}))))
                 acc
                 (filter #(re-find source-ext (str %)) (file-seq (fs/file dir))))

         (str/ends-with? entry ".jar")
         (let [zf (ZipFile. (str dir))
               artifact (str/replace (str (fs/file-name entry)) #"\.jar$" "")]
           (reduce (fn [acc en]
                     (let [k (.getName ^java.util.zip.ZipEntry en)]
                       (if (or (get acc k) (str/starts-with? k "META-INF/"))
                         acc
                         (assoc acc k {:src (slurp (.getInputStream zf en))
                                       :path (str artifact "/" k)
                                       :order order
                                       :dep true}))))
                   acc
                   (filter #(re-find source-ext (.getName ^java.util.zip.ZipEntry %))
                           (enumeration-seq (.entries zf)))))

         :else acc)))
   {}
   entries))

;; Kind codes. They end up in every occurrence, so they stay numeric.
(def VAR-DEF 0)
(def VAR-USE 1)
(def EXT-USE 2)
(def LOCAL-DEF 3)
(def LOCAL-USE 4)
(def NS-DEF 5)
(def NS-USE 6)
(def KEYWORD 7)

;; Lower wins when two occurrences claim the same source range.
(def priority {VAR-DEF 0 NS-DEF 1 LOCAL-DEF 2 VAR-USE 3 EXT-USE 3 NS-USE 3
               LOCAL-USE 4 KEYWORD 5})

(defn table
  "Numbers the rows of [key row] pairs in order, first key wins. Returns
  {:idx {key row-number} :rows [row]}. The page addresses a symbol by its row
  number, and :idx is what turns an analysis element into that number."
  [pairs]
  (let [[idx rows]
        (reduce (fn [[idx rows :as acc] [k row]]
                  (if (get idx k)
                    acc
                    [(assoc! idx k (count rows)) (conj! rows row)]))
                [(transient {}) (transient [])]
                pairs)]
    {:idx (persistent! idx) :rows (persistent! rows)}))

(defn occurrence
  "One clickable range. Nil when clj-kondo reported no position, when the range
  spans lines, or when the symbol it points at is not in a table. A usage with
  no position is one no source range points at, such as `deref` behind @."
  [filename kind target [row col end-col end-row]]
  (when (and target row col end-col (= row end-row))
    {:filename filename :row row :col col :end-col end-col
     :kind kind :target target}))

(defn named-occurrence
  "Occurrence covering the name of an analysis element."
  [{:keys [filename name-row name-col name-end-col name-end-row]} kind target]
  (occurrence filename kind target [name-row name-col name-end-col name-end-row]))

(defn form-occurrence
  "Occurrence covering a whole analysis element. Locals and keywords carry no
  separate name position."
  [{:keys [filename row col end-col end-row]} kind target]
  (occurrence filename kind target [row col end-col end-row]))

(defn tuples
  "Occurrences as the page reads them: [row col end-col kind target]. Ranges
  that overlap keep the highest priority occurrence."
  [occurrences]
  (->> occurrences
       (sort-by (juxt :row :col #(priority (:kind %))))
       (reduce (fn [acc {:keys [row col] :as o}]
                 (let [prev (peek acc)]
                   (if (and prev (= row (:row prev)) (< col (:end-col prev)))
                     acc
                     (conj acc o))))
               [])
       (mapv (juxt :row :col :end-col :kind :target))))

(defn browsable-files
  "Analysed files whose source we can show, project first, then classpath
  order. Jar entries that classpath order shadowed are left out."
  [analysis src-index]
  (->> (into #{} (mapcat #(map :filename %)) (vals analysis))
       (filter src-index)
       (sort-by (fn [f]
                  (let [{:keys [dep order path]} (src-index f)]
                    [(if dep 1 0) order path])))
       vec))

(defn var-fields [file-idx {:keys [ns name filename name-row name-col
                                   arglist-strs doc private defined-by]}]
  [(str ns) (str name) (file-idx filename -1) name-row name-col
   (some-> arglist-strs vec) doc (if private 1 0) (str defined-by)])

(defn local-fields [file-idx {:keys [filename name row col end-col
                                     scope-end-row scope-end-col]}]
  [(file-idx filename -1) row col (str name)
   (or scope-end-row row) (or scope-end-col end-col)])

(defn keyword-name [{:keys [ns name]}]
  (if ns (str ns "/" name) (str name)))

(defn by-position
  "Analysis comes back in the order the files happened to finish, which with
  :parallel differs per run. Table ids end up in URLs, so fix the order."
  [elements]
  (sort-by (juxt :filename #(or (:name-row %) (:row %)) #(or (:name-col %) (:col %)))
           elements))

(defn -main []
  (let [entries (classpath)
        src-index (sources entries)
        an (analyze entries)
        {:keys [namespace-definitions namespace-usages var-definitions
                var-usages locals local-usages keywords]} an
        files (browsable-files an src-index)
        file-idx (into {} (map-indexed (fn [i f] [f i])) files)
        file-lines (into {} (map (fn [f] [f (str/split-lines (:src (src-index f)))])) files)
        ;; A namespace is known from its definition or from anyone requiring it,
        ;; and only the definition knows the file.
        {ns-id :idx nss :rows}
        (table (concat (map (fn [{:keys [name filename]}]
                              [name [(str name) (file-idx filename -1)]])
                            (by-position namespace-definitions))
                       (map (fn [{:keys [to]}] [to [(str to) -1]])
                            (by-position namespace-usages))))

        {var-id :idx vars :rows}
        (table (map (fn [{:keys [ns name] :as m}]
                      [[ns name] (var-fields file-idx m)])
                    (by-position var-definitions)))

        ;; a usage of something no analysed file defines: clojure.core and friends
        {ext-id :idx exts :rows}
        (table (keep (fn [{:keys [to name]}]
                       (when-not (var-id [to name])
                         [(str to "/" name) [(str to) (str name)]]))
                     (by-position var-usages)))

        {local-id :idx locs :rows}
        (table (map (fn [{:keys [filename id] :as m}]
                      [[filename id] (local-fields file-idx m)])
                    (by-position locals)))

        {kw-id :idx kws :rows}
        (table (map (fn [m]
                      (let [k (keyword-name m)]
                        [k [k (if (:auto-resolved m) 1 0)]]))
                    (by-position keywords)))

        spelled? (fn [{:keys [filename row col end-col]} name]
                   (let [line (nth (file-lines filename []) (dec row) nil)]
                     (when (and line (<= end-col (inc (count line))))
                       (let [text (subs line (dec col) (dec end-col))]
                         (or (= text (str name))
                             (str/ends-with? text (str "/" name)))))))

        ;; A usage produced by macroexpansion is reported at the position of
        ;; the expanding form, so its range covers text that is not the name.
        ;; Keeping those would turn a whole call into one misleading link.
        var-usage (fn [{:keys [to name] :as m}]
                    (let [id (var-id [to name])
                          o (if id
                              (named-occurrence m VAR-USE id)
                              (named-occurrence m EXT-USE (ext-id (str to "/" name))))]
                      (when (and o (spelled? o name)) o)))

        occurrences
        (concat
         (keep #(named-occurrence % NS-DEF (ns-id (:name %))) namespace-definitions)
         (keep #(named-occurrence % NS-USE (ns-id (:to %))) namespace-usages)
         (keep #(named-occurrence % VAR-DEF (var-id [(:ns %) (:name %)])) var-definitions)
         (keep var-usage var-usages)
         (keep #(form-occurrence % LOCAL-DEF (local-id [(:filename %) (:id %)])) locals)
         (keep #(named-occurrence % LOCAL-USE (local-id [(:filename %) (:id %)])) local-usages)
         (keep #(form-occurrence % KEYWORD (kw-id (keyword-name %))) keywords))

        by-file (group-by :filename occurrences)
        data {:repo (str (fs/file-name root))
              :files (mapv (fn [f]
                             (let [{:keys [path dep src]} (src-index f)]
                               {:p path
                                :d (if dep 1 0)
                                :s src
                                :o (tuples (by-file f))}))
                           files)
              :vars vars
              :exts exts
              :locals locs
              :nss nss
              :kws kws}
        ;; ASCII-only output: the page carries no charset declaration of its
        ;; own. "<" is escaped as well so that a "</script>" inside a source
        ;; file cannot close the data island early.
        json (str/replace (json/generate-string data {:escape-non-ascii true})
                          "<" "\\u003c")
        ;; string/string replace is literal: no regex quoting wanted here
        html (-> (slurp (fs/file here "index.template.html"))
                 (str/replace "/*APP_CSS*/" (slurp (fs/file here "app.css")))
                 (str/replace "/*APP_JS*/" (slurp (fs/file here "app.js")))
                 (str/replace "\"APP_DATA\"" json))]
    (fs/create-dirs out-dir)
    (spit (fs/file out-dir "index.html") html)
    (println "files" (count files)
             (str "(" (count (remove #(:dep (src-index %)) files)) " project)")
             "vars" (count vars)
             "locals" (count locs)
             "size" (format "%.1fMB" (/ (fs/size (fs/file out-dir "index.html"))
                                        1048576.0)))))

(-main)
