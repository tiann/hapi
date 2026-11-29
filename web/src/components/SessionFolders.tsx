import { useState, type FormEvent, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { SessionFolders } from '@hapi/protocol/apiTypes'
import { apiErrorMessage, type ApiClient } from '@/api/client'
import { ArrowLeftIcon, FolderIcon, PlusCircleIcon } from '@/components/icons'
import { TrashIcon } from '@/components/SessionActionMenu'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

type Folder = SessionFolders['folders'][number]
type FolderUpdate = (current: SessionFolders) => SessionFolders

export function useSessionFolders(api: ApiClient | null) {
    const queryClient = useQueryClient()
    // Scoped per hub + namespace so a switched login never writes another namespace's tree.
    const queryKey = queryKeys.sessionFolders(api?.getReadStateScope?.() ?? null)
    const query = useQuery({
        queryKey,
        queryFn: () => api ? api.getSessionFolders() : Promise.resolve({ folders: [], assignments: {} }),
        enabled: Boolean(api),
    })
    const mutation = useMutation({
        // Apply edits to the hub's latest tree so a stale tab doesn't overwrite another device's folders.
        mutationFn: async (update: FolderUpdate) => api!.putSessionFolders(update(await api!.getSessionFolders())),
        onSuccess: (saved) => queryClient.setQueryData(queryKey, saved),
    })
    return { data: query.data, save: mutation.mutateAsync, refetch: query.refetch }
}

/** Folder paths in tree order, e.g. "Work / Client A". */
function folderPaths(folders: Folder[], parentId: string | null = null, prefix = ''): { id: string; path: string }[] {
    return folders.filter(folder => folder.parentId === parentId).flatMap(folder => {
        const path = prefix + folder.name
        return [{ id: folder.id, path }, ...folderPaths(folders, folder.id, `${path} / `)]
    })
}

const rowButton = 'flex min-h-9 min-w-0 items-center gap-2 rounded-lg px-2 text-left text-sm hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]'

export function SessionFoldersNav(props: {
    data: SessionFolders
    openId: string | null
    onOpen: (folderId: string | null) => void
    save: (update: FolderUpdate) => Promise<unknown>
}) {
    const { t } = useTranslation()
    const { data, openId, onOpen, save } = props
    const [creating, setCreating] = useState(false)
    const [deleting, setDeleting] = useState(false)
    const folder = data.folders.find(f => f.id === openId)

    const deleteFolder = async () => {
        await save(current => {
            const doomed = new Set([openId, ...folderPaths(current.folders, openId).map(f => f.id)])
            return {
                folders: current.folders.filter(f => !doomed.has(f.id)),
                assignments: Object.fromEntries(Object.entries(current.assignments).filter(([, id]) => !doomed.has(id))),
            }
        })
        onOpen(folder?.parentId ?? null)
    }

    return (
        <nav className="flex flex-col gap-0.5" aria-label={t('sessions.folders.label')}>
            <div className="flex min-w-0 items-center gap-1">
                {folder ? (
                    <>
                        <button type="button" aria-label={t('sessions.folders.back')} className={rowButton} onClick={() => onOpen(folder.parentId)}>
                            <ArrowLeftIcon className="h-4 w-4" />
                        </button>
                        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={folder.name}>{folder.name}</span>
                    </>
                ) : null}
                <button type="button" className={rowButton} onClick={() => setCreating(true)}>
                    <PlusCircleIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)]" />
                    <span>{t(folder ? 'sessions.folders.newSubfolder' : 'sessions.folders.new')}</span>
                </button>
                {folder ? (
                    <button type="button" className={rowButton} aria-label={t('sessions.folders.delete')} title={t('sessions.folders.delete')} onClick={() => setDeleting(true)}>
                        <TrashIcon className="h-4 w-4 text-[var(--app-hint)]" />
                    </button>
                ) : null}
            </div>
            {data.folders.filter(f => f.parentId === (folder?.id ?? null)).map(child => (
                <button key={child.id} type="button" className={rowButton} title={child.name} onClick={() => onOpen(child.id)}>
                    <FolderIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)]" />
                    <span className="min-w-0 truncate font-medium">{child.name}</span>
                </button>
            ))}
            {creating ? (
                <FolderDialog
                    title={t(folder ? 'sessions.folders.newSubfolder' : 'sessions.folders.new')}
                    submitLabel={t('sessions.folders.create')}
                    initial=""
                    valid={value => value.trim() !== ''}
                    onClose={() => setCreating(false)}
                    onSubmit={name => save(current => ({
                        ...current,
                        folders: [...current.folders, { id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, name, parentId: folder?.id ?? null }],
                    }))}
                >
                    {(value, setValue) => (
                        <input
                            autoFocus
                            aria-label={t('sessions.folders.name')}
                            placeholder={t('sessions.folders.name')}
                            className={inputClass}
                            maxLength={100}
                            value={value}
                            onChange={event => setValue(event.target.value)}
                        />
                    )}
                </FolderDialog>
            ) : null}
            {folder ? (
                <ConfirmDialog
                    isOpen={deleting}
                    title={t('sessions.folders.delete')}
                    description={t('sessions.folders.deleteDescription', { name: folder.name })}
                    confirmLabel={t('sessions.folders.delete')}
                    confirmingLabel={t('sessions.folders.deleting')}
                    isPending={false}
                    destructive
                    onClose={() => setDeleting(false)}
                    onConfirm={deleteFolder}
                />
            ) : null}
        </nav>
    )
}

export function MoveToFolderDialog(props: {
    data: SessionFolders
    sessionId: string
    onClose: () => void
    save: (update: FolderUpdate) => Promise<unknown>
}) {
    const { t } = useTranslation()
    const { data, sessionId, save } = props
    return (
        <FolderDialog
            title={t('sessions.folders.moveTo')}
            submitLabel={t('sessions.folders.move')}
            initial={data.assignments[sessionId] ?? ''}
            valid={value => value !== (data.assignments[sessionId] ?? '')}
            onClose={props.onClose}
            onSubmit={folderId => save(current => {
                const { [sessionId]: _, ...assignments } = current.assignments
                return { ...current, assignments: folderId ? { ...assignments, [sessionId]: folderId } : assignments }
            })}
        >
            {(value, setValue) => (
                <select aria-label={t('sessions.folders.label')} className={inputClass} value={value} onChange={event => setValue(event.target.value)}>
                    <option value="">{t('sessions.folders.none')}</option>
                    {folderPaths(data.folders).map(option => <option key={option.id} value={option.id}>{option.path}</option>)}
                </select>
            )}
        </FolderDialog>
    )
}

const inputClass = 'w-full rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-base text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]'

function FolderDialog(props: {
    title: string
    submitLabel: string
    initial: string
    onClose: () => void
    onSubmit: (value: string) => Promise<unknown>
    valid: (value: string) => boolean
    children: (value: string, setValue: (value: string) => void) => ReactNode
}) {
    const { t } = useTranslation()
    const [value, setValue] = useState(props.initial)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const invalid = !props.valid(value)

    const submit = async (event: FormEvent) => {
        event.preventDefault()
        if (busy || invalid) return
        setBusy(true)
        setError(null)
        try {
            await props.onSubmit(value.trim())
            props.onClose()
        } catch (err) {
            setError(apiErrorMessage(err, t('dialog.error.default')))
            setBusy(false)
        }
    }

    return (
        <Dialog open onOpenChange={open => { if (!open && !busy) props.onClose() }}>
            <DialogContent className="max-w-sm" aria-describedby={undefined}>
                <DialogHeader>
                    <DialogTitle>{props.title}</DialogTitle>
                </DialogHeader>
                <form className="flex flex-col gap-3" onSubmit={submit}>
                    {props.children(value, setValue)}
                    {error ? <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p> : null}
                    <div className="flex justify-end gap-2">
                        <Button type="button" variant="secondary" disabled={busy} onClick={props.onClose}>{t('button.cancel')}</Button>
                        <Button type="submit" disabled={busy || invalid}>{props.submitLabel}</Button>
                    </div>
                </form>
            </DialogContent>
        </Dialog>
    )
}
