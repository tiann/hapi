import { useQuery } from '@tanstack/react-query'
import { useCallback, useMemo } from 'react'
import type { ApiClient } from '@/api/client'
import type { SkillSummary } from '@/types/api'
import type { Suggestion } from '@/hooks/useActiveSuggestions'
import { queryKeys } from '@/lib/query-keys'
import { getRecentSkills } from '@/lib/recent-skills'
import { fuzzySkillDistance } from '@/utils/skillSearch'

export function useSkills(
    api: ApiClient | null,
    sessionId: string | null
): {
    skills: SkillSummary[]
    isLoading: boolean
    error: string | null
    getSuggestions: (query: string) => Promise<Suggestion[]>
} {
    const resolvedSessionId = sessionId ?? 'unknown'

    const query = useQuery({
        queryKey: queryKeys.skills(resolvedSessionId),
        queryFn: async ({ signal }) => {
            if (!api || !sessionId) {
                throw new Error('Session unavailable')
            }
            const response = await api.getSkills(sessionId, { signal })
            if (!response.success) {
                throw new Error(response.error ?? 'Failed to load skills')
            }
            return response
        },
        enabled: Boolean(api && sessionId),
        // Skills change only when the user edits files on the machine, so
        // polling them on a timer just burns relay bandwidth on an answer
        // that is almost always identical. getSuggestions() refetches when
        // the user actually types "$", which is the moment freshness matters.
        staleTime: 5 * 60_000,
        refetchOnWindowFocus: true,
        gcTime: 30 * 60 * 1000,
        retry: false,
    })

    const skills = useMemo(() => {
        if (query.data?.success && query.data.skills) {
            return query.data.skills
        }
        return []
    }, [query.data])

    const getSuggestions = useCallback(async (queryText: string): Promise<Suggestion[]> => {
        // Fire-and-forget for the same reason as useSlashCommands: the RPC can
        // stall behind a wedged CLI, and the menu must not block on it.
        if (queryText === '$') {
            void query.refetch()
        }
        const currentSkills = skills
        const recent = getRecentSkills()
        const getRecency = (name: string) => recent[name] ?? 0
        const searchTerm = queryText.startsWith('$')
            ? queryText.slice(1).toLowerCase()
            : queryText.toLowerCase()

        if (!searchTerm) {
            return [...currentSkills]
                .sort((a, b) => getRecency(b.name) - getRecency(a.name) || a.name.localeCompare(b.name))
                .map((skill) => ({
                    key: `$${skill.name}`,
                    text: `$${skill.name}`,
                    label: `$${skill.name}`,
                    description: skill.description,
                    source: 'builtin'
                }))
        }

        return currentSkills
            .map(skill => {
                const name = skill.name.toLowerCase()
                let score: number
                if (name === searchTerm) score = 0
                else if (name.startsWith(searchTerm)) score = 1
                else if (name.includes(searchTerm)) score = 2
                else score = 3 + fuzzySkillDistance(searchTerm, name)
                return { skill, score, recency: getRecency(skill.name) }
            })
            .filter(item => item.score < Infinity)
            .sort((a, b) => a.score - b.score || b.recency - a.recency || a.skill.name.localeCompare(b.skill.name))
            .map(({ skill }) => ({
                key: `$${skill.name}`,
                text: `$${skill.name}`,
                label: `$${skill.name}`,
                description: skill.description,
                source: 'builtin'
            }))
    }, [query.refetch, skills])

    return {
        skills,
        isLoading: query.isLoading,
        error: query.error instanceof Error ? query.error.message : query.error ? 'Failed to load skills' : null,
        getSuggestions,
    }
}
