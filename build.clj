#!/usr/bin/env bb

;; Builds a static, browsable HTML view of a Clojure codebase from clj-kondo
;; analysis. Every var, local, namespace and keyword becomes a clickable span
;; that knows its definition and all of its usages.
;;
;; Usage: bb build.clj [project-root]
;;
;; The whole classpath is analysed, dependencies included, so a call into
;; cheshire or clojure.core links to that source instead of dead-ending.

(require '[babashka.fs :as fs]
         '[babashka.pods :as pods]
         '[babashka.process :refer [shell]]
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
  (let [{:keys [out exit]} (shell {:dir (str root) :out :string :err :string
                                   :continue true}
                                  "clojure" "-Spath")]
    (when-not (zero? exit)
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

(defn interner
  "Table builder. Returns a map of :intern! (key value -> index), :lookup
  (key -> index or nil) and :table (delay of the interned values)."
  []
  (let [idx (atom {})
        table (atom [])]
    {:intern! (fn [k v]
                (or (@idx k)
                    (let [i (count @table)]
                      (swap! idx assoc k i)
                      (swap! table conj v)
                      i)))
     :lookup #(@idx %)
     :table table}))

(defn drop-overlaps
  "Occurrences sorted by position; keeps the highest-priority one per range."
  [os]
  (->> os
       (sort-by (fn [[r c _ k]] [r c (priority k)]))
       (reduce (fn [acc [r c :as o]]
                 (let [[pr _ pec] (peek acc)]
                   (if (and pr (= pr r) (< c pec)) acc (conj acc o))))
               [])))

(defn -main []
  (let [entries (classpath)
        src-index (sources entries)
        an (analyze entries)
        {:keys [namespace-definitions namespace-usages var-definitions
                var-usages locals local-usages keywords]} an
        ;; only files whose source we can show: skips jar entries clj-kondo
        ;; analysed but that classpath order shadowed
        files (->> (into #{} (mapcat #(map :filename %)) (vals an))
                   (filter src-index)
                   ;; project first, then classpath order, so `src` leads and
                   ;; the dependency tree follows the order deps.edn resolved
                   (sort-by (fn [f] [(if (:dep (src-index f)) 1 0)
                                     (:order (src-index f))
                                     (:path (src-index f))]))
                   vec)
        file-idx (into {} (map-indexed (fn [i f] [f i])) files)
        sources (mapv #(:src (src-index %)) files)
        vt (interner), et (interner), lt (interner), nt (interner), kt (interner)
        occs (into {} (map (fn [i] [i (atom [])])) (range (count files)))
        ;; Usages that no source range points at - `deref` behind @, `fn*`
        ;; behind #() - come back without a row and are dropped here.
        add! (fn [filename row col end-col kind target]
               (when-let [a (and row col end-col (occs (file-idx filename)))]
                 (swap! a conj [row col end-col kind target])))]

    (doseq [{:keys [name filename name-row name-col name-end-col name-end-row]}
            namespace-definitions]
      (let [id ((:intern! nt) name [(str name) (file-idx filename -1)])]
        (when (= name-row name-end-row)
          (add! filename name-row name-col name-end-col NS-DEF id))))

    (doseq [{:keys [to]} namespace-usages]
      ((:intern! nt) to [(str to) -1]))

    (doseq [{:keys [ns name filename name-row name-col name-end-col name-end-row
                    arglist-strs doc private defined-by]}
            var-definitions]
      (let [id ((:intern! vt) [ns name]
                [(str ns) (str name) (file-idx filename -1) name-row name-col
                 (some-> arglist-strs vec) doc (if private 1 0) (str defined-by)])]
        (when (= name-row name-end-row)
          (add! filename name-row name-col name-end-col VAR-DEF id))))

    ;; A usage produced by macroexpansion is reported at the position of the
    ;; expanding form, so its range covers text that is not the name. Those are
    ;; dropped: they would turn a whole call into one misleading link.
    (let [file-lines (mapv str/split-lines sources)
          line-of (fn [filename row]
                    (when-let [i (file-idx filename)]
                      (nth (file-lines i) (dec row) nil)))
          spelled? (fn [filename name row col end-col]
                     (when-let [line (and row col end-col (line-of filename row))]
                       (when (<= end-col (inc (count line)))
                         (let [t (subs line (dec col) (dec end-col))
                               n (str name)]
                           (or (= t n) (str/ends-with? t (str "/" n)))))))]
      (doseq [{:keys [to name filename name-row name-col name-end-col name-end-row]}
              var-usages]
        (when (and (= name-row name-end-row)
                   (spelled? filename name name-row name-col name-end-col))
          (if-let [id ((:lookup vt) [to name])]
            (add! filename name-row name-col name-end-col VAR-USE id)
            (add! filename name-row name-col name-end-col EXT-USE
                  ((:intern! et) (str to "/" name) [(str to) (str name)]))))))

    (doseq [{:keys [filename id name row col end-col end-row
                    scope-end-row scope-end-col]} locals]
      (let [lid ((:intern! lt) [filename id]
                 [(file-idx filename -1) row col (str name)
                  (or scope-end-row row) (or scope-end-col end-col)])]
        (when (= row end-row)
          (add! filename row col end-col LOCAL-DEF lid))))

    (doseq [{:keys [filename id name-row name-col name-end-col name-end-row]}
            local-usages]
      (when (and (= name-row name-end-row) name-col)
        (when-let [lid ((:lookup lt) [filename id])]
          (add! filename name-row name-col name-end-col LOCAL-USE lid))))

    (doseq [{:keys [filename row col end-col end-row ns name auto-resolved]}
            keywords]
      (when (= row end-row)
        (let [k (if ns (str ns "/" name) (str name))]
          (add! filename row col end-col KEYWORD
                ((:intern! kt) k [k (if auto-resolved 1 0)])))))

    (doseq [{:keys [filename to name-row name-col name-end-col name-end-row]}
            namespace-usages]
      (when (= name-row name-end-row)
        (add! filename name-row name-col name-end-col NS-USE
              ((:intern! nt) to [(str to) -1]))))

    (let [data {:repo (str (fs/file-name root))
                :files (mapv (fn [i]
                               (let [f (src-index (nth files i))]
                                 {:p (:path f)
                                  :d (if (:dep f) 1 0)
                                  :s (nth sources i)
                                  :o (drop-overlaps @(occs i))}))
                             (range (count files)))
                :vars @(:table vt)
                :exts @(:table et)
                :locals @(:table lt)
                :nss @(:table nt)
                :kws @(:table kt)}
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
               "vars" (count @(:table vt))
               "locals" (count @(:table lt))
               "size" (format "%.1fMB" (/ (fs/size (fs/file out-dir "index.html"))
                                          1048576.0))))))

(-main)
