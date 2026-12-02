import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react'
import MiniSearch from 'minisearch'
import { BottomSheet } from './BottomSheet'
import { dataUrl } from './dataUrl'
import { trailLabel } from './display'
import { GraphView, type GraphDim } from './GraphView'
import {
  buildAdj,
  capsFor,
  directDegree,
  localKeepIds,
  localMaxFor,
  type LocalScope,
} from './graphShared'
import { initialStep, readDevice, settingsFor } from './graph3d/quality'
import { NotePanel, NoteSheetHeader } from './NotePanel'
import { ResizeHandle } from './ResizeHandle'
import { buildResultLabels, searchDisplayLabel } from './searchLabels'
import { openingSnap, type Snap } from './sheetPhysics'
import { TouchGuide } from './TouchGuide'
import type { GraphData, GraphNode, NoteData, SearchDoc } from './types'
import { useFocusHistory, type FocusSnap } from './useFocusHistory'
import { InsetStore } from './visibleInsets'
import { supportsWebGL } from './webgl'

const STACK_MQ = '(max-width: 860px)'
const LS_GRAPH_DIM = 'ishara-graph-dim'
const LS_LOCAL_SCOPE = 'ishara-local-scope'
const LS_NOTE_WIDTH = 'ishara-note-width'
const LS_SHEET_SNAP = 'ishara-sheet-snap'
const LS_TOUCH_GUIDE = 'ishara-touch-guide-v2'
const LS_RECENT = 'ishara-recent-searches'
const MIN_NOTE_PX = 160
const MAX_NOTE_FRAC = 0.82
const DEFAULT_NOTE_WIDTH = 380
const MAX_RECENT = 8

function isQuranNode(n: GraphNode): boolean {
  return n.type === 'word' || n.type === 'root' || n.type === 'surah'
}

function saveDataOn(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'connection' in navigator &&
    Boolean((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData)
  )
}

function detectLowPower(): boolean {
  if (typeof window === 'undefined') return false
  const narrow = window.matchMedia('(max-width: 900px)').matches
  const coarse = window.matchMedia('(pointer: coarse)').matches
  return narrow || coarse || saveDataOn() || prefersReducedMotion()
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * 3D wherever WebGL works — iPhone, Safari, the home-screen PWA and Android phones
 * included. How heavy the 3D scene is gets decided (and adapted to measured frame
 * times) by graph3d/quality.ts, not by guessing "mobile = flat". A saved choice wins;
 * without WebGL the flat 2D view is the only option.
 */
function readGraphDim(): GraphDim {
  if (!supportsWebGL()) return '2d'
  try {
    const saved = localStorage.getItem(LS_GRAPH_DIM)
    if (saved === '2d' || saved === '3d') return saved
  } catch {
    /* ignore */
  }
  return '3d'
}

/** Local view tier: just the direct links (default) or the wider related cluster too. */
function readLocalScope(): LocalScope {
  try {
    const saved = localStorage.getItem(LS_LOCAL_SCOPE)
    if (saved === 'direct' || saved === 'related') return saved
  } catch {
    /* ignore */
  }
  return 'direct'
}

function readStoredPx(key: string, fallback: number): number {
  try {
    const raw = localStorage.getItem(key)
    if (raw == null) return fallback
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? n : fallback
  } catch {
    return fallback
  }
}

function readRecent(): string[] {
  try {
    const raw = localStorage.getItem(LS_RECENT)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((x): x is string => typeof x === 'string').slice(0, MAX_RECENT)
  } catch {
    return []
  }
}

function clampNoteSize(size: number, containerSize: number, minFrac = 0): number {
  if (containerSize <= 0) return size
  const max = Math.min(containerSize * MAX_NOTE_FRAC, containerSize - containerSize * 0.3)
  const min = Math.max(MIN_NOTE_PX, containerSize * minFrac)
  return Math.round(Math.min(Math.max(size, min), Math.max(min, max)))
}

function readRememberedSnap(): string | null {
  try {
    return localStorage.getItem(LS_SHEET_SNAP)
  } catch {
    return null
  }
}

function normalizeGraph(g: GraphData): GraphData {
  const seen = new Set<string>()
  const nodes = g.nodes.filter((n) => {
    if (!isQuranNode(n)) return false
    if (seen.has(n.id)) return false
    seen.add(n.id)
    return true
  })
  const ids = new Set(nodes.map((n) => n.id))
  const links = g.links.filter((l) => ids.has(l.source) && ids.has(l.target))
  return {
    ...g,
    nodes,
    links,
    meta: { ...g.meta, nodeCount: nodes.length, linkCount: links.length },
  }
}

function querySurahIntent(query: string): number | null {
  const q = query.trim().toLowerCase()
  const ayah = q.match(/\b(?:ayah|ayat|aya|verse)?\s*0*(\d{1,3})\s*:\s*\d{1,3}\b/)
  if (ayah) return Number(ayah[1])
  const surah = q.match(/\b(?:surah|sura|sude|chapter)\s+0*(\d{1,3})\b/)
  if (surah) return Number(surah[1])
  return null
}

function rankResults(results: SearchDoc[], query: string, docs: SearchDoc[]): SearchDoc[] {
  const surahIntent = querySurahIntent(query)
  if (!surahIntent) return results
  const exact = docs.find((d) => d.type === 'surah' && d.slug.startsWith(String(surahIntent).padStart(3, '0')))
  const withExact = exact ? [exact, ...results.filter((r) => r.id !== exact.id)] : results
  return withExact.sort((a, b) => {
    const aExact = a.type === 'surah' && a.slug.startsWith(String(surahIntent).padStart(3, '0')) ? 0 : 1
    const bExact = b.type === 'surah' && b.slug.startsWith(String(surahIntent).padStart(3, '0')) ? 0 : 1
    return aExact - bExact
  })
}

export default function App() {
  if (new URLSearchParams(window.location.search).get('debug') === '1') {
    const w = window as unknown as { __isharaApp?: { renders: number } }
    w.__isharaApp = { renders: (w.__isharaApp?.renders ?? 0) + 1 }
  }
  const [fullGraph, setFullGraph] = useState<GraphData | null>(null)
  const [localGraph, setLocalGraph] = useState<GraphData | null>(null)
  const [searchDocs, setSearchDocs] = useState<SearchDoc[]>([])
  const [focusId, setFocusId] = useState<string | null>(null)
  const [note, setNote] = useState<NoteData | null>(null)
  const [noteLoading, setNoteLoading] = useState(false)
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [lowPower, setLowPower] = useState(detectLowPower)
  const [graphDim, setGraphDim] = useState<GraphDim>(readGraphDim)
  const [webglFailed, setWebglFailed] = useState(() => !supportsWebGL())
  const [mode, setMode] = useState<'local' | 'global'>('global')
  const [localScope, setLocalScope] = useState<LocalScope>(readLocalScope)
  // Which 3D node budget is in force. The 3D view owns the quality tier (it adapts to frame times)
  // and reports it; until it does, start from the same device-hint step it will start from.
  const [reducedGraph, setReducedGraph] = useState(
    () => settingsFor(initialStep(readDevice()), { dpr: window.devicePixelRatio || 1, area: 0, compact: false }).reducedGraph,
  )
  const [resultsOpen, setResultsOpen] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [graphError, setGraphError] = useState<string | null>(null)
  const [graphLoading, setGraphLoading] = useState(false)
  const [sheetSnap, setSheetSnap] = useState<Snap>('peek')
  const [sheetDragging, setSheetDragging] = useState(false)
  const [touchGuideVisible, setTouchGuideVisible] = useState(false)
  const [graphMenuOpen, setGraphMenuOpen] = useState(false)
  const [recentSearches, setRecentSearches] = useState<string[]>(readRecent)
  const [stacked, setStacked] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(STACK_MQ).matches : false,
  )
  const [noteWidth, setNoteWidth] = useState(() => readStoredPx(LS_NOTE_WIDTH, DEFAULT_NOTE_WIDTH))
  const mainRef = useRef<HTMLDivElement>(null)
  const searchWrapRef = useRef<HTMLDivElement>(null)
  const noteWidthRef = useRef(noteWidth)
  noteWidthRef.current = noteWidth
  const applyNoteWidth = useCallback((next: number) => {
    noteWidthRef.current = next
    setNoteWidth(next)
  }, [])
  const sheetSnapRef = useRef<Snap>('peek')
  /** What the sheet reports about the graph it covers; the graph views read it without a React render. */
  const insets = useMemo(() => new InsetStore(), [])
  const focusIdRef = useRef(focusId)
  const modeRef = useRef(mode)
  const queryRef = useRef(query)
  const noteRef = useRef(note)
  focusIdRef.current = focusId
  modeRef.current = mode
  queryRef.current = query
  noteRef.current = note
  const localGraphCache = useRef(new Map<string, GraphData>())
  const localGraphRequest = useRef(0)
  const fullGraphRequest = useRef<Promise<GraphData | null> | null>(null)
  const initialUrlHandled = useRef(false)
  const byIdRef = useRef(new Map<string, SearchDoc | GraphNode>())

  const rememberRecent = useCallback((q: string) => {
    const trimmed = q.trim()
    if (trimmed.length < 2) return
    setRecentSearches((prev) => {
      const next = [trimmed, ...prev.filter((x) => x.toLowerCase() !== trimmed.toLowerCase())].slice(0, MAX_RECENT)
      try {
        localStorage.setItem(LS_RECENT, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 900px), (pointer: coarse), (prefers-reduced-motion: reduce)')
    const sync = () => setLowPower(detectLowPower())
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    const mq = window.matchMedia(STACK_MQ)
    const sync = () => setStacked(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  // The search bar floats over the top of the graph on a phone; tell the graph so it centres below it.
  useEffect(() => {
    const host = mainRef.current
    const wrap = searchWrapRef.current
    if (!stacked || !host || !wrap) {
      insets.set({ top: 0 })
      return
    }
    const apply = () =>
      insets.set({ top: Math.max(0, Math.round(wrap.getBoundingClientRect().bottom - host.getBoundingClientRect().top + 6)) })
    apply()
    const ro = new ResizeObserver(apply)
    ro.observe(wrap)
    ro.observe(host)
    return () => ro.disconnect()
  }, [insets, stacked])

  // Desktop: keep the side panel's width inside the window.
  useEffect(() => {
    const el = mainRef.current
    if (!el) return
    const applyClamp = () => {
      const { width } = el.getBoundingClientRect()
      applyNoteWidth(clampNoteSize(noteWidthRef.current, width))
    }
    applyClamp()
    const ro = new ResizeObserver(applyClamp)
    ro.observe(el)
    return () => ro.disconnect()
  }, [applyNoteWidth, fullGraph, localGraph])

  const persistNoteSize = useCallback(() => {
    try {
      localStorage.setItem(LS_NOTE_WIDTH, String(noteWidthRef.current))
    } catch {
      /* ignore quota / private mode */
    }
  }, [])

  /** Desktop: drag the gutter to resize the side panel. (The phone's sheet is BottomSheet.) */
  const onNoteResize = useCallback(
    (deltaPx: number) => {
      const el = mainRef.current
      if (!el) return
      const { width } = el.getBoundingClientRect()
      applyNoteWidth(clampNoteSize(noteWidthRef.current + deltaPx, width))
    },
    [applyNoteWidth],
  )

  const onNoteResizeEnd = useCallback(() => {
    setSheetDragging(false)
    persistNoteSize()
  }, [persistNoteSize])

  /** Move the phone sheet to a snap. The last non-peek snap is remembered for the next selection. */
  const setSnap = useCallback((next: Snap) => {
    sheetSnapRef.current = next
    setSheetSnap(next)
    if (next !== 'peek') {
      try {
        localStorage.setItem(LS_SHEET_SNAP, next)
      } catch {
        /* ignore quota / private mode */
      }
    }
  }, [])

  const collapseSheet = useCallback(() => {
    if (sheetSnapRef.current !== 'peek') setSnap('peek')
  }, [setSnap])

  /** A word was selected: show its title card, or the open sheet if the reader has used it before. */
  const openSheet = useCallback(() => {
    if (!stacked || sheetSnapRef.current !== 'peek') return
    const next = openingSnap(readRememberedSnap())
    if (next !== 'peek') setSnap(next)
  }, [setSnap, stacked])

  useEffect(() => {
    let cancelled = false

    fetch(dataUrl('search.json'))
      .then((r) => {
        if (!r.ok) throw new Error(`search.json ${r.status}`)
        return r.json()
      })
      .then((docs: SearchDoc[]) => {
        if (cancelled) return
        setSearchDocs(docs.filter((n) => isQuranNode(n as GraphNode)))
      })
      .catch((e: unknown) => {
        console.error(e)
        if (!cancelled) setLoadError(e instanceof Error ? e.message : 'Failed to load search index')
      })
    return () => {
      cancelled = true
    }
  }, [])

  const mini = useMemo(() => {
    const docs = searchDocs.length
      ? searchDocs
      : fullGraph?.nodes.map(({ id, slug, type, label, title, searchText }) => ({
          id,
          slug,
          type,
          label,
          title,
          searchText: searchText ?? '',
        })) ?? []
    if (!docs.length) return null
    const ms = new MiniSearch<SearchDoc>({
      fields: ['searchText', 'label', 'title', 'slug'],
      storeFields: ['id', 'slug', 'type', 'label', 'title'],
      searchOptions: { boost: { label: 3, slug: 2 }, fuzzy: 0.15, prefix: true },
    })
    try {
      ms.addAll(docs)
    } catch (e) {
      console.error(e)
      for (const n of docs) {
        try {
          ms.add(n)
        } catch {
          /* skip duplicate ids */
        }
      }
    }
    return ms
  }, [fullGraph, searchDocs])

  const results = useMemo(() => {
    if (!mini || !deferredQuery.trim()) return []
    const raw = mini.search(deferredQuery.trim()).slice(0, 40) as unknown as SearchDoc[]
    return rankResults(raw, deferredQuery, searchDocs).slice(0, 12)
  }, [mini, deferredQuery, searchDocs])

  // Disambiguated labels are computed over the whole index (not just the visible results) so a
  // result reads the same whatever else is on screen. Ranking above is untouched.
  const resultLabels = useMemo(() => buildResultLabels(searchDocs), [searchDocs])

  const byId = useMemo(() => {
    const m = new Map<string, SearchDoc | GraphNode>()
    for (const n of searchDocs) m.set(n.id, n)
    if (fullGraph) {
      for (const n of fullGraph.nodes) m.set(n.id, n)
    }
    byIdRef.current = m
    return m
  }, [fullGraph, searchDocs])

  const bySlug = useMemo(() => {
    const m = new Map<string, string>()
    for (const n of searchDocs) m.set(n.slug, n.id)
    if (fullGraph) {
      for (const n of fullGraph.nodes) m.set(n.slug, n.id)
    }
    return m
  }, [fullGraph, searchDocs])

  const [animate, setAnimate] = useState(() => {
    try {
      const v = localStorage.getItem('ishara-animate')
      if (v === '0') return false
      if (v === '1') return true
    } catch {
      /* ignore */
    }
    // Animation (idle drift, link particles) is on by default everywhere; only a
    // reduced-motion preference (or Save-Data) opts out. The 2D view still holds
    // itself back on low-power devices (see GraphView2D).
    return !prefersReducedMotion() && !saveDataOn()
  })
  const [versesLoading, setVersesLoading] = useState(false)

  const loadNote = useCallback(async (id: string | null) => {
    if (!id) {
      setNote(null)
      setNoteLoading(false)
      setVersesLoading(false)
      return
    }
    setNoteLoading(true)
    setVersesLoading(false)
    try {
      const r = await fetch(dataUrl(`notes/${id}.json`))
      if (!r.ok) throw new Error('note missing')
      const data = (await r.json()) as NoteData
      setNote({ ...data, versesLoaded: !data.versesFile })
    } catch {
      setNote(null)
    } finally {
      setNoteLoading(false)
    }
  }, [])

  const loadAllVersesNow = useCallback(() => {
    if (!note?.versesFile || note.versesLoaded) return
    setVersesLoading(true)
    void fetch(dataUrl(`notes/${note.versesFile}`))
      .then((r) => (r.ok ? r.json() : null))
      .then((verses: NoteData['verses']) => {
        if (!verses) return
        setNote((prev) =>
          prev
            ? {
                ...prev,
                verses,
                versesTotal: verses.length,
                versesLoaded: true,
              }
            : prev,
        )
      })
      .finally(() => setVersesLoading(false))
  }, [note])

  const loadLocalGraph = useCallback(async (id: string) => {
    const cached = localGraphCache.current.get(id)
    const requestId = ++localGraphRequest.current
    if (cached) {
      setLocalGraph(cached)
      setGraphError(null)
      return
    }
    setGraphLoading(true)
    setGraphError(null)
    try {
      const r = await fetch(dataUrl(`neighborhoods/${id}.json`))
      if (!r.ok) throw new Error(`neighborhood ${r.status}`)
      const g = normalizeGraph((await r.json()) as GraphData)
      localGraphCache.current.set(id, g)
      if (localGraphRequest.current === requestId) setLocalGraph(g)
    } catch (e) {
      console.error(e)
      if (localGraphRequest.current === requestId) {
        setGraphError(e instanceof Error ? e.message : 'Failed to load local graph')
      }
    } finally {
      if (localGraphRequest.current === requestId) setGraphLoading(false)
    }
  }, [])

  const loadFullGraph = useCallback((): Promise<GraphData | null> => {
    if (fullGraph) return Promise.resolve(fullGraph)
    if (fullGraphRequest.current) return fullGraphRequest.current
    setGraphLoading(true)
    setGraphError(null)
    const request = fetch(dataUrl('graph.json'))
      .then((r) => {
        if (!r.ok) throw new Error(`graph.json ${r.status}`)
        return r.json() as Promise<GraphData>
      })
      .then((payload) => {
        const g = normalizeGraph(payload)
        setFullGraph(g)
        return g
      })
      .catch((e: unknown) => {
        console.error(e)
        setGraphError(e instanceof Error ? e.message : 'Failed to load full graph')
        return null
      })
      .finally(() => {
        fullGraphRequest.current = null
        setGraphLoading(false)
      })
    fullGraphRequest.current = request
    return request
  }, [fullGraph])

  useEffect(() => {
    void loadFullGraph()
  }, [loadFullGraph])

  const applyFocus = useCallback(
    async (snap: FocusSnap, opts?: { openSheet?: boolean }) => {
      setFocusId(snap.focusId)
      setMode(snap.mode)
      if (snap.query != null) setQuery(snap.query)
      setResultsOpen(false)
      if (snap.focusId) {
        if (stacked && (opts?.openSheet ?? true)) openSheet()
        await Promise.all([
          loadNote(snap.focusId),
          snap.mode === 'local' ? loadLocalGraph(snap.focusId) : Promise.resolve(),
        ])
      } else {
        setNote(null)
        setNoteLoading(false)
        if (stacked) collapseSheet()
        if (snap.mode === 'global') void loadFullGraph()
      }
    },
    [collapseSheet, loadFullGraph, loadLocalGraph, loadNote, openSheet, stacked],
  )

  const {
    canGoBack,
    prevTrail,
    pushFocus,
    replaceFocus,
    seedInitial,
    goBack: historyGoBack,
  } = useFocusHistory({
    onRestore: (snap) => {
      void applyFocus(snap, { openSheet: Boolean(snap.focusId) })
    },
    getSlug: (id) => byIdRef.current.get(id)?.slug,
  })

  const selectId = useCallback(
    async (id: string, opts?: { skipHistory?: boolean; mode?: 'local' | 'global'; openSheet?: boolean }) => {
      const nextMode = opts?.mode ?? 'local'
      const cur = focusIdRef.current
      const curMode = modeRef.current
      if (!opts?.skipHistory && (cur !== id || curMode !== nextMode)) {
        const doc = cur ? byIdRef.current.get(cur) : null
        const label = doc
          ? trailLabel(doc.slug || doc.title, 'label' in doc ? doc.label : undefined)
          : noteRef.current
            ? trailLabel(noteRef.current.slug, noteRef.current.meaning)
            : undefined
        pushFocus(
          { focusId: id, mode: nextMode, query: queryRef.current },
          label || undefined,
        )
      } else if (opts?.skipHistory) {
        replaceFocus({ focusId: id, mode: nextMode, query: queryRef.current })
      }
      rememberRecent(queryRef.current)
      setQuery('')
      await applyFocus({ focusId: id, mode: nextMode }, { openSheet: opts?.openSheet ?? !opts?.skipHistory })
    },
    [applyFocus, pushFocus, rememberRecent, replaceFocus],
  )

  // Deep links work as soon as the compact search index is ready.
  useEffect(() => {
    if (initialUrlHandled.current) return
    if (!searchDocs.length && !fullGraph) return
    const params = new URLSearchParams(window.location.search)
    const focus = params.get('focus')
    const idParam = params.get('id')
    const id = (focus && bySlug.get(focus)) || idParam || null
    initialUrlHandled.current = true
    if (id && byId.has(id)) {
      seedInitial({ focusId: id, mode: 'local' })
      void applyFocus({ focusId: id, mode: 'local' }, { openSheet: true })
    } else {
      seedInitial({ focusId: null, mode: 'global' })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on first data ready
  }, [searchDocs.length, fullGraph])

  const goBack = useCallback(() => {
    historyGoBack()
  }, [historyGoBack])

  const setExploreAll = useCallback(() => {
    setGraphMenuOpen(false)
    const leavingFocus = Boolean(focusIdRef.current) || modeRef.current !== 'global'
    if (leavingFocus) {
      const doc = focusIdRef.current ? byIdRef.current.get(focusIdRef.current) : null
      pushFocus(
        { focusId: null, mode: 'global' },
        doc ? trailLabel(doc.slug || doc.title, doc.label) : undefined,
      )
    } else {
      replaceFocus({ focusId: null, mode: 'global' })
    }
    setFocusId(null)
    setMode('global')
    setNote(null)
    collapseSheet()
    void loadFullGraph()
  }, [collapseSheet, loadFullGraph, pushFocus, replaceFocus])

  const setLocalMode = useCallback(() => {
    setGraphMenuOpen(false)
    if (modeRef.current !== 'local') {
      pushFocus({ focusId: focusIdRef.current, mode: 'local' })
    } else {
      replaceFocus({ focusId: focusIdRef.current, mode: 'local' })
    }
    setMode('local')
    if (focusIdRef.current) void loadLocalGraph(focusIdRef.current)
  }, [loadLocalGraph, pushFocus, replaceFocus])

  // The local view needs ALL of the focus's direct neighbours, which the clipped neighbourhood file
  // cannot guarantee for a hub; use the full graph once it is loaded (it loads at startup) and keep the
  // neighbourhood file as the fast first paint / fallback.
  const displayGraph = mode === 'global' ? fullGraph : (fullGraph ?? localGraph)
  const effectiveDim: GraphDim = webglFailed ? '2d' : graphDim

  // Numbers for the scope control: the focus's direct links, and how many nodes "+ Related" draws.
  const localAdj = useMemo(
    () => (mode === 'local' && displayGraph ? buildAdj(displayGraph.links) : null),
    [mode, displayGraph],
  )
  const scopeCounts = useMemo(() => {
    if (mode !== 'local' || !focusId || !displayGraph || !localAdj) return null
    const focusNode = displayGraph.nodes.find((n) => n.id === focusId)
    if (!focusNode) return null
    // The same budget the renderer applies: the 3D quality tier in 3D, the device guess in 2D.
    const reduced = effectiveDim === '3d' ? reducedGraph : lowPower
    const max = localMaxFor(capsFor(effectiveDim, reduced), reduced)
    const direct = directDegree(focusNode, localAdj)
    const related = localKeepIds(focusId, localAdj, displayGraph.nodes, max, 'related').size
    // What "+ Related" would add on top of the direct view (nothing for a hub that already fills the cap).
    return { direct, related, extra: related - (1 + Math.min(direct, max - 1)) }
  }, [mode, focusId, displayGraph, localAdj, effectiveDim, reducedGraph, lowPower])
  const noteDegree = useMemo(() => {
    if (!note) return undefined
    if (note.degree != null) return note.degree
    return (fullGraph ?? localGraph)?.nodes.find((n) => n.id === note.id)?.degree
  }, [note, fullGraph, localGraph])
  const chooseLocalScope = useCallback((next: LocalScope) => {
    setGraphMenuOpen(false)
    setLocalScope(next)
    try {
      localStorage.setItem(LS_LOCAL_SCOPE, next)
    } catch {
      /* ignore */
    }
  }, [])
  const nodeCount = fullGraph?.meta.nodeCount ?? searchDocs.length
  const mobileSheetReady = stacked && (noteLoading || !!note)
  const mobileSheetVisible = mobileSheetReady && sheetSnap !== 'peek'
  const trimmedQuery = deferredQuery.trim()
  const showEmptySearch = resultsOpen && trimmedQuery.length >= 2 && results.length === 0
  const showRecent = resultsOpen && !trimmedQuery && recentSearches.length > 0

  const onGraphPointerDownCapture = useCallback(() => {
    if (!touchGuideVisible) return
    setTouchGuideVisible(false)
    try {
      localStorage.setItem(LS_TOUCH_GUIDE, '1')
    } catch {
      /* ignore */
    }
  }, [touchGuideVisible])

  useEffect(() => {
    if (!stacked || !displayGraph || mobileSheetVisible) return
    try {
      if (localStorage.getItem(LS_TOUCH_GUIDE) === '1') return
    } catch {
      /* show the guide when storage is unavailable */
    }
    const showTimer = window.setTimeout(() => setTouchGuideVisible(true), 550)
    const hideTimer = window.setTimeout(() => {
      setTouchGuideVisible(false)
      try {
        localStorage.setItem(LS_TOUCH_GUIDE, '1')
      } catch {
        /* ignore */
      }
    }, 7200)
    return () => {
      window.clearTimeout(showTimer)
      window.clearTimeout(hideTimer)
    }
  }, [displayGraph, mobileSheetVisible, stacked])

  // Dismiss search on outside click / Escape
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setResultsOpen(false)
        setGraphMenuOpen(false)
      }
    }
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node | null
      if (searchWrapRef.current && t && !searchWrapRef.current.contains(t)) {
        setResultsOpen(false)
      }
      const menu = document.querySelector('.graph-menu')
      const toggle = document.querySelector('.graph-menu-toggle')
      if (graphMenuOpen && menu && toggle && t && !menu.contains(t) && !toggle.contains(t)) {
        setGraphMenuOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointer)
    }
  }, [graphMenuOpen])

  const toggleAnimate = useCallback(() => {
    setAnimate((a) => {
      const next = !a
      try {
        localStorage.setItem('ishara-animate', next ? '1' : '0')
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  const toggleGraphDim = useCallback(() => {
    setGraphDim((d) => {
      const next: GraphDim = d === '3d' ? '2d' : '3d'
      try {
        localStorage.setItem(LS_GRAPH_DIM, next)
      } catch {
        /* ignore */
      }
      return next
    })
  }, [])

  const navigateSlug = useCallback(
    (slug: string) => {
      const id = bySlug.get(slug)
      if (id) void selectId(id)
    },
    [bySlug, selectId],
  )

  const resultLabel = (r: SearchDoc) => {
    const p = resultLabels.get(r.id)
    if (!p) return searchDisplayLabel(r)
    return (
      <>
        {p.meaning}
        {p.bw ? ` · ${p.bw}` : null}
        {p.lemma ? (
          <>
            {' · '}
            <span className="result-lemma" dir="rtl" lang="ar">
              {p.lemma}
            </span>
          </>
        ) : null}
        {p.sense != null ? (
          <>
            {' · '}
            <span className="result-sense" title={`Sense ${p.sense}`}>
              {p.sense}
            </span>
          </>
        ) : null}
      </>
    )
  }

  if (loadError) {
    return <div className="loading">Could not load graph: {loadError}</div>
  }

  const dimTitle = webglFailed
    ? '3D needs WebGL, which is unavailable here'
    : effectiveDim === '3d'
      ? 'Showing the 3D graph — switch to flat 2D'
      : 'Showing the flat 2D graph — switch to 3D'
  // The 2D/3D switch is its own header button (`dim-toggle`, below) on every layout, so
  // it stays one tap away on a phone instead of hiding in the Graph menu.
  const graphControls = (
    <>
      <button
        type="button"
        className={animate ? 'active' : ''}
        onClick={toggleAnimate}
        title="Obsidian-style Animate"
        aria-pressed={animate}
      >
        Animate
      </button>
      <button
        type="button"
        className={mode === 'local' ? 'active' : ''}
        onClick={setLocalMode}
        aria-pressed={mode === 'local'}
      >
        Local graph
      </button>
      <button
        type="button"
        className={mode === 'global' ? 'active' : ''}
        onClick={setExploreAll}
        aria-pressed={mode === 'global'}
      >
        Explore all
      </button>
      {scopeCounts && (
        <div className="scope-toggle" role="group" aria-label="Local graph scope">
          <button
            type="button"
            className={localScope === 'direct' ? 'active' : ''}
            aria-pressed={localScope === 'direct'}
            onClick={() => chooseLocalScope('direct')}
            title="The focus and all of its direct links"
          >
            Direct · {scopeCounts.direct.toLocaleString('en-US')}
          </button>
          <button
            type="button"
            className={localScope === 'related' ? 'active' : ''}
            aria-pressed={localScope === 'related'}
            onClick={() => chooseLocalScope('related')}
            disabled={scopeCounts.extra <= 0 && localScope !== 'related'}
            title={
              scopeCounts.extra <= 0
                ? 'Nothing more to add: the direct links already fill the view'
                : 'Also show related nodes two hops away, dimmer'
            }
          >
            + Related · {scopeCounts.related.toLocaleString('en-US')}
          </button>
        </div>
      )}
    </>
  )

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          Ishara
          <span>Qur’anic meaning graph · {nodeCount.toLocaleString()} words/roots/surahs</span>
        </div>
        <div className="header-actions">
          <button
            type="button"
            className="back-btn"
            disabled={!canGoBack}
            onClick={goBack}
            title={prevTrail ? `Back to ${prevTrail}` : 'Go back'}
            aria-label={prevTrail ? `Back to ${prevTrail}` : 'Go back'}
          >
            ← Back
            {prevTrail ? <span className="back-trail">{prevTrail}</span> : null}
          </button>
          <button
            type="button"
            className={`dim-toggle${effectiveDim === '3d' ? ' active' : ''}`}
            onClick={toggleGraphDim}
            disabled={webglFailed}
            title={dimTitle}
            aria-label="3D graph view"
            aria-pressed={effectiveDim === '3d'}
          >
            3D
          </button>
          <div className="header-actions-desktop">{graphControls}</div>
          <div className="header-actions-mobile">
            <button
              type="button"
              className={`graph-menu-toggle${graphMenuOpen ? ' active' : ''}`}
              aria-expanded={graphMenuOpen}
              aria-haspopup="menu"
              onClick={() => setGraphMenuOpen((o) => !o)}
            >
              Graph
            </button>
            {graphMenuOpen && (
              <div className="graph-menu" role="menu">
                {graphControls}
              </div>
            )}
          </div>
        </div>
      </header>

      <div
        className={`main${stacked ? ' main--stacked' : ' main--side'}${mobileSheetReady ? ' main--sheet-ready' : ''}${mobileSheetVisible ? ' main--sheet-open' : ''}${sheetDragging ? ' main--sheet-dragging' : ''}`}
        ref={mainRef}
        // --sheet-height / --sheet-peek-height are written by BottomSheet itself (no React render per frame).
        style={{ '--note-width': `${noteWidth}px` } as CSSProperties}
      >
        <div className="graph-host" onPointerDownCapture={onGraphPointerDownCapture}>
          <div className="search-wrap" ref={searchWrapRef}>
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setResultsOpen(true)
              }}
              onFocus={() => setResultsOpen(true)}
              placeholder="Search word, root, surah, meaning…"
              aria-label="Search Qur’anic meanings"
              aria-autocomplete="list"
              aria-expanded={resultsOpen}
              autoComplete="off"
              enterKeyHint="search"
            />
            {resultsOpen && results.length > 0 && (
              <ul className="results" role="listbox">
                {results.map((r) => (
                  <li key={r.id}>
                    <button type="button" onClick={() => void selectId(r.id)}>
                      <span className={`badge ${r.type}`}>{r.type}</span>
                      <span>{resultLabel(r)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {showEmptySearch && (
              <div className="results results-empty" role="status">
                <p>
                  No word, root, or surah matched <strong>{trimmedQuery}</strong>.
                </p>
                <p className="muted">
                  Ishara links lemmas that appear in 3+ surahs. Particles and many proper names (e.g. Musa,
                  Pharaoh) are not separate hubs — try a meaning like <em>mercy</em>, <em>believe</em>, or a
                  surah name.
                </p>
              </div>
            )}
            {showRecent && (
              <ul className="results results-recent" role="listbox" aria-label="Recent searches">
                {recentSearches.map((q) => (
                  <li key={q}>
                    <button
                      type="button"
                      onClick={() => {
                        setQuery(q)
                        setResultsOpen(true)
                      }}
                    >
                      <span className="badge">recent</span>
                      <span>{q}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {displayGraph ? (
            <GraphView
              graph={displayGraph}
              focusId={focusId}
              mode={mode}
              lowPower={lowPower}
              animate={animate}
              measurePaused={sheetDragging}
              dim={effectiveDim}
              scope={localScope}
              onGraphBudget={setReducedGraph}
              onFallback={() => setWebglFailed(true)}
              focusLemma={note && note.id === focusId ? note.lemma : undefined}
              insets={insets}
              onSelect={(id) => void selectId(id, { openSheet: true })}
              // A tap on empty graph (never a drag: those rotate) folds the sheet back to its peek.
              onBackgroundTap={collapseSheet}
            />
          ) : (
            <div className="graph-pane graph-loading">
              <div>
                <strong>{graphError ? 'Graph unavailable' : graphLoading ? 'Graph loading' : 'Search ready'}</strong>
                <span>
                  {graphError ??
                    (focusId
                      ? 'Opening the local meaning map for this selection.'
                      : 'Search a word, root, or surah to open its local map.')}
                </span>
              </div>
            </div>
          )}
          {touchGuideVisible && <TouchGuide />}
        </div>
        {stacked ? (
          <BottomSheet
            snap={sheetSnap}
            hidden={!mobileSheetReady}
            onSnapChange={(next) => setSnap(next)}
            onDragActive={setSheetDragging}
            containerRef={mainRef}
            insets={insets}
            reducedMotion={prefersReducedMotion()}
            header={
              <NoteSheetHeader
                note={note}
                loading={noteLoading}
                expanded={sheetSnap !== 'peek'}
                onBack={canGoBack ? goBack : undefined}
                backTrail={prevTrail}
                onClose={collapseSheet}
              />
            }
          >
            <NotePanel
              note={note}
              loading={noteLoading}
              versesLoading={versesLoading}
              onNavigate={navigateSlug}
              onNeedAllVerses={loadAllVersesNow}
              degree={noteDegree}
              inSheet
            />
          </BottomSheet>
        ) : (
          <>
            <ResizeHandle
              orientation="vertical"
              onResize={onNoteResize}
              onResizeStart={() => setSheetDragging(true)}
              onResizeEnd={onNoteResizeEnd}
            />
            <NotePanel
              note={note}
              loading={noteLoading}
              versesLoading={versesLoading}
              onNavigate={navigateSlug}
              onNeedAllVerses={loadAllVersesNow}
              degree={noteDegree}
            />
          </>
        )}
      </div>

      <footer className="footer">
        Sources: Arabic (Quran.com / Tanzil), Sahih International, Abdullah Yusuf Ali, Quranic Arabic Corpus,
        Lane lexicon. Study tool — not a fatwa source. · Curious mind. Builder mode! 🇸🇬
      </footer>
    </div>
  )
}
