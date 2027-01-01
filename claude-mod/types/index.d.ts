// tracked: the card, color = its status color; untracked: app up, no card; offline: app unreachable
export type Link = { kind: 'tracked'; url: string; title: string; color: string } | { kind: 'untracked' } | { kind: 'offline' }

// todos late, and due within the next 7 days, in the session's project; project null: across all of Trame
export type Due = { late: number; soon: number; project: string | null }

declare module 'claude-code' {
  interface PluginState {
    trame: { link: Link | null; due: Due }
  }
}
