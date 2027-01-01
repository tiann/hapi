import { AssistantRuntimeProvider } from '@assistant-ui/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ApiClient } from '../src/api/client'
import { HappyComposer } from '../src/components/AssistantChat/HappyComposer'
import { ModelSelectControl } from '../src/components/NewSession/ModelSelectControl'
import { useSkills } from '../src/hooks/queries/useSkills'
import { useHappyRuntime } from '../src/lib/assistant-runtime'
import { I18nProvider } from '../src/lib/i18n-context'
import type { Session } from '../src/types/api'
import '../src/index.css'

const api = new ApiClient('fixture')
const client = new QueryClient()
const session = { id: 'fixture', active: true, thinking: false } as Session
const mode = new URLSearchParams(location.search)
const models = Array.from({ length: 24 }, (_, i) => ({ value: `sample-${i}`, label: `Sample ${i}` }))

function NewSessionModelFixture() {
    const [model, setModel] = useState(models[0].value)
    return <ModelSelectControl value={model} options={models} onChange={setModel} />
}

function Fixture() {
    const runtime = useHappyRuntime({ session, blocks: [], messagesVersion: 0, historyVersion: 0,
        isSending: false, isRunning: false, onSendMessage: () => {}, onAbort: async () => {} })
    const { skills, getSuggestions } = useSkills(api, 'fixture')
    return <AssistantRuntimeProvider runtime={runtime}>
        <main className="mx-auto max-w-3xl pt-80">
            <HappyComposer
                agentFlavor="codex"
                active
                autocompleteSuggestions={getSuggestions}
                autocompleteSkillNames={skills.map(skill => skill.name)}
                availableModelOptions={mode.has('models') ? models : undefined}
                onModelChange={mode.has('models') ? () => {} : undefined}
            />
        </main>
    </AssistantRuntimeProvider>
}

createRoot(document.getElementById('root')!).render(
    <QueryClientProvider client={client}>
        <I18nProvider>{mode.has('new-session') ? <NewSessionModelFixture /> : <Fixture />}</I18nProvider>
    </QueryClientProvider>
)
