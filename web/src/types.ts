export type NodeType = 'word' | 'root' | 'surah'

export type GraphNode = {
  id: string
  slug: string
  type: NodeType
  label: string
  title: string
  color: string
  lemma?: string
  searchText?: string
  surahCount?: number
  ayahCount?: number
  surah?: number
  /** Direct links of this node in the FULL graph (not just those drawn). Exported by the build. */
  degree?: number
}

export type GraphLink = {
  source: string
  target: string
}

export type GraphData = {
  nodes: GraphNode[]
  links: GraphLink[]
  colors: Record<string, string>
  meta: { nodeCount: number; linkCount: number; attribution: string }
}

export type SearchDoc = Pick<GraphNode, 'id' | 'slug' | 'type' | 'label' | 'title'> & {
  searchText: string
  /** Arabic lemma (word) or root (root) from vault front matter; used only to tell apart identical result labels. */
  lemma?: string
}

export type NoteVerse = {
  ref: string
  surah: string
  arabic: string
  wordForm: string
  gloss: string
  sahihInternational: string
  yusufAli?: string
  urdu?: string
  /** Build-time Urdu surface forms to highlight for this occurrence */
  urduHits?: string[]
  url: string
  fromWord?: string
}

export type TrMode = 'all' | 'en' | 'ur'

export type NoteData = {
  id: string
  slug: string
  type: NodeType
  title: string
  html: string
  meaning?: string
  lemma?: string
  root?: string
  surahCount?: number
  ayahCount?: number
  surahs?: string[]
  words?: string[]
  roots?: string[]
  verses?: NoteVerse[]
  versesTotal?: number
  versesFile?: string
  versesLoaded?: boolean
  /** Direct links in the full graph, when the note file carries it; otherwise read from the graph node. */
  degree?: number
}
