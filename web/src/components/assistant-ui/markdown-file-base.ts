import { createContext } from 'react'

// Session file being previewed; relative links/images resolve against its directory.
// fileSearch carries the preview's browsing context (origin/tab/query) so Back still returns to it.
export type MarkdownFileSearch = { origin?: 'chat'; tab?: 'changes' | 'directories'; query?: string }
export type MarkdownFileBaseValue = {
    sessionId: string
    filePath: string
    workspacePath: string | null
    fileSearch: MarkdownFileSearch
}
export const MarkdownFileBaseContext = createContext<MarkdownFileBaseValue | null>(null)
