import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionFolders } from '@hapi/protocol/apiTypes'
import { I18nProvider } from '@/lib/i18n-context'
import { MoveToFolderDialog, SessionFoldersNav } from './SessionFolders'

afterEach(cleanup)

const data: SessionFolders = {
    folders: [
        { id: 'work', name: 'Work', parentId: null },
        { id: 'client', name: 'Client', parentId: 'work' },
        { id: 'home', name: 'Home', parentId: null },
    ],
    assignments: { s1: 'client', s2: 'home' },
}

it('deletes a folder with its subfolders and unfiles their chats', async () => {
    const save = vi.fn(async (update: (current: SessionFolders) => SessionFolders) => update(data))
    const onOpen = vi.fn()
    render(<I18nProvider><SessionFoldersNav data={data} openId="work" onOpen={onOpen} save={save} /></I18nProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Delete folder' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete folder' }).at(-1)!)
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith(null))
    expect(await save.mock.results[0]!.value).toEqual({
        folders: [{ id: 'home', name: 'Home', parentId: null }],
        assignments: { s2: 'home' },
    })
})

it('moves a chat to a nested folder and back out', async () => {
    const save = vi.fn(async (update: (current: SessionFolders) => SessionFolders) => update(data))
    render(<I18nProvider><MoveToFolderDialog data={data} sessionId="s2" save={save} onClose={vi.fn()} /></I18nProvider>)
    const select = screen.getByRole('combobox')
    expect(screen.getByRole('option', { name: 'Work / Client' })).toBeTruthy()
    fireEvent.change(select, { target: { value: 'client' } })
    fireEvent.click(screen.getByRole('button', { name: 'Move' }))
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect((await save.mock.results[0]!.value).assignments).toEqual({ s1: 'client', s2: 'client' })
    expect(save.mock.calls[0]![0]({ ...data, assignments: { s2: 'home' } }).assignments).toEqual({ s2: 'client' })
})
