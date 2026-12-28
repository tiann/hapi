import type { Locale } from '@/lib/use-translation'

export interface Voice {
    id: string
    name: string
    gender: 'female' | 'male'
    description: string
    aliases?: Partial<Record<Locale, string>>
}

// Offered only when the hub returns no voices for the account, so its plan is not
// known either. Leave out Voice Library voices: free plans cannot use them over the API.
export const VOICES: Voice[] = [
    {
        id: '21m00Tcm4TlvDq8ikWAM',
        name: 'Rachel',
        aliases: { 'zh-CN': '瑞秋' },
        gender: 'female',
        description: 'Calm, professional',
    },
    {
        id: 'TxGEqnHWrfWFTfGW9XjX',
        name: 'Josh',
        aliases: { 'zh-CN': '乔什' },
        gender: 'male',
        description: 'Deep, smooth',
    },
    {
        id: 'pNInz6obpgDQGcFmaJgB',
        name: 'Adam',
        aliases: { 'zh-CN': '亚当' },
        gender: 'male',
        description: 'Narration, clear',
    },
    { id: 'AZnzlk1XvdvUeBnXmlld', name: 'Domi', gender: 'female', description: 'Strong, confident' },
    { id: 'MF3mGyEYCl7XYWbV9V6O', name: 'Elli', gender: 'female', description: 'Young, clear' },
    { id: 'VR6AewLTigWG4xSOukaG', name: 'Arnold', gender: 'male', description: 'Crisp, authoritative' },
    { id: 'ErXwobaYiN019PkySvjV', name: 'Antoni', gender: 'male', description: 'Well-rounded' },
    { id: 'yoZ06aMxZJJ28mfd3POQ', name: 'Sam', gender: 'male', description: 'Raspy, dynamic' },
]

export function getVoiceById(id: string | null): Voice | undefined {
    return VOICES.find(v => v.id === id)
}

export function getFallbackVoices(locale: Locale): Voice[] {
    return VOICES.map((voice) => ({
        ...voice,
        name: voice.aliases?.[locale] ?? voice.name,
    }))
}
