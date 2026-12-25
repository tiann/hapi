export const localeLabels = {
    en: 'English',
    'zh-CN': '简体中文',
    ru: 'Русский',
    ja: '日本語',
    uk: 'Українська',
} as const

export type Locale = keyof typeof localeLabels

export const localeOptions = (Object.keys(localeLabels) as Locale[]).map((value) => ({
    value,
    label: localeLabels[value],
}))
