import { createRoot } from 'react-dom/client'
import { Outlet, createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { ApiClient } from '../src/api/client'
import { HappyChatProvider, type HappyChatContextValue } from '../src/components/AssistantChat/context'
import { getUserBubbleClassName, UserBubbleContent } from '../src/components/AssistantChat/messages/user-bubble'
import { I18nProvider } from '../src/lib/i18n-context'
import { decodeBase64 } from '../src/lib/utils'
import '../src/index.css'

const prompt = [
    String.raw`Please check D:\Projects\demo\.front`,
    String.raw`--path=D:\_work\.config`,
    String.raw`路径：D:\项目\.配置`,
    String.raw`D:\_work\.env.local`,
    String.raw`C:\PROGRA~1\.config`,
].join('\n')

const chat: HappyChatContextValue = {
    api: {} as ApiClient,
    sessionId: 'fixture-session',
    metadata: { path: 'D:\\repo', host: 'fixture' },
    terminalToolDisplayMode: 'compact',
    showSessionSummaryInChat: false,
    disabled: false,
    onRefresh: () => {},
    hasMoreMessages: false,
    isSyncingTail: false,
    isLoadingMoreMessages: false,
    loadOlderMessagesPreservingScroll: async () => 'loaded',
}

function Bubble({ name, text }: { name: string; text: string }) {
    return <div className={getUserBubbleClassName()} data-testid={name}><UserBubbleContent text={text} /></div>
}

function UserBubbleFixture() {
    return (
        <main className="mx-auto max-w-3xl space-y-5 px-4 py-8">
            <h1 className="text-lg font-semibold">Sent user messages</h1>
            <HappyChatProvider value={chat}>
                <Bubble name="user-message" text={prompt} />
                <Bubble name="user-message-with-env" text={String.raw`Did you check D:\C++\..cache\.env\..? See D:\repo\README.md`} />
                <Bubble name="user-message-with-link" text={String.raw`D:\repo\.front–D:\repo\README.md`} />
                <Bubble name="user-message-with-math" text={String.raw`\(x+1\)D:\repo\.front`} />
                <Bubble name="user-message-with-prose" text={String.raw`Open (config D:\repo\.front)\.`} />
            </HappyChatProvider>
        </main>
    )
}

const rootRoute = createRootRoute({ component: Outlet })
const bubbleRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: UserBubbleFixture })
const fileRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/sessions/$sessionId/file',
    validateSearch: (search: Record<string, unknown>) => ({ path: typeof search.path === 'string' ? search.path : '' }),
    component: function FileTarget() {
        const { path } = fileRoute.useSearch()
        return <div data-testid="file-target">{decodeBase64(path).text}</div>
    },
})
const router = createRouter({
    routeTree: rootRoute.addChildren([bubbleRoute, fileRoute]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
})

createRoot(document.getElementById('root')!).render(
    <I18nProvider>
        <RouterProvider router={router} />
    </I18nProvider>
)
