import { useCallback, useEffect, useState } from 'react'
import { ApiClient, ApiError } from '@/api/client'
import { AUTH_PROXY_REDIRECT_MESSAGE, openAuthProxySignIn } from '@/api/authProxy'
import { LanguageSwitcher } from '@/components/LanguageSwitcher'
import { Spinner } from '@/components/Spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { useTranslation } from '@/lib/use-translation'
import { isPasskeyCancelled, isPasskeySupported, signInWithPasskey } from '@/lib/passkey'
import type { ServerUrlResult } from '@/hooks/useServerUrl'

type LoginPromptProps = {
    mode?: 'login' | 'bind' | 'cloudflare' | 'reconnect'
    onReconnect?: () => void
    onChooseHub?: () => void
    onLogin?: (token: string) => void
    onBind?: (token: string) => Promise<void>
    onRetryCloudflare?: () => Promise<unknown> | void
    onReauthenticateCloudflare?: () => void
    cloudflareLogoutUrl?: string
    onPasskeyLogin?: (passkeySession: string) => void
    baseUrl: string
    serverUrl: string | null
    setServerUrl: (input: string) => ServerUrlResult
    clearServerUrl: () => void
    requireServerUrl?: boolean
    error?: string | null
}

export function LoginPrompt(props: LoginPromptProps) {
    const { t } = useTranslation()
    const isBindMode = props.mode === 'bind'
    const isCloudflareMode = props.mode === 'cloudflare'
    const isReconnecting = props.mode === 'reconnect'
    const [showTokenFallback, setShowTokenFallback] = useState(false)
    const [isRetryingCloudflare, setIsRetryingCloudflare] = useState(false)
    const [accessToken, setAccessToken] = useState('')
    const [isLoading, setIsLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [isServerDialogOpen, setIsServerDialogOpen] = useState(false)
    const [serverInput, setServerInput] = useState(props.serverUrl ?? '')
    const [serverError, setServerError] = useState<string | null>(null)
    const [isPasskeyLoading, setIsPasskeyLoading] = useState(false)
    const canUsePasskey = !isBindMode && Boolean(props.onPasskeyLogin) && isPasskeySupported()

    const handlePasskeyLogin = useCallback(async () => {
        if (!props.onPasskeyLogin) return
        if (props.requireServerUrl && !props.serverUrl) {
            setServerError(t('login.server.required'))
            setIsServerDialogOpen(true)
            return
        }
        setIsPasskeyLoading(true)
        setError(null)
        try {
            const session = await signInWithPasskey(props.baseUrl)
            props.onPasskeyLogin(session)
        } catch (e) {
            if (isPasskeyCancelled(e)) return
            const code = e instanceof ApiError ? e.code : undefined
            setError(code === 'passkey_popup_blocked'
                ? t('login.passkey.popupBlocked')
                : code === 'passkey_revoked'
                    ? t('login.passkey.revoked')
                    : t('login.passkey.failed'))
        } finally {
            setIsPasskeyLoading(false)
        }
    }, [props, t])

    const handleSubmit = useCallback(async (e: React.FormEvent) => {
        e.preventDefault()

        const trimmedToken = accessToken.trim()
        if (!trimmedToken) {
            setError(t('login.error.enterToken'))
            return
        }

        if (!isBindMode && props.requireServerUrl && !props.serverUrl) {
            setServerError(t('login.server.required'))
            setIsServerDialogOpen(true)
            return
        }

        setIsLoading(true)
        setError(null)

        try {
            if (isBindMode) {
                if (!props.onBind) {
                    setError(t('login.error.bindingUnavailable'))
                    return
                }
                await props.onBind(trimmedToken)
            } else {
                // Validate token by attempting to authenticate
                const client = new ApiClient('', { baseUrl: props.baseUrl })
                await client.authenticate({ accessToken: trimmedToken })
                // If successful, pass token to parent
                if (!props.onLogin) {
                    setError(t('login.error.loginUnavailable'))
                    return
                }
                props.onLogin(trimmedToken)
            }
        } catch (e) {
            const fallbackMessage = isBindMode ? t('login.error.bindFailed') : t('login.error.authFailed')
            setError(e instanceof Error ? e.message : fallbackMessage)
        } finally {
            setIsLoading(false)
        }
    }, [accessToken, props, t, isBindMode])

    useEffect(() => {
        if (!isServerDialogOpen) {
            return
        }
        setServerInput(props.serverUrl ?? '')
    }, [isServerDialogOpen, props.serverUrl])

    const handleSaveServer = useCallback((e: React.FormEvent) => {
        e.preventDefault()
        const result = props.setServerUrl(serverInput)
        if (!result.ok) {
            setServerError(result.error)
            return
        }
        setServerError(null)
        setServerInput(result.value)
        setIsServerDialogOpen(false)
    }, [props, serverInput])

    const handleClearServer = useCallback(() => {
        props.clearServerUrl()
        setServerInput('')
        setServerError(null)
        setIsServerDialogOpen(false)
    }, [props])

    const handleServerDialogOpenChange = useCallback((open: boolean) => {
        setIsServerDialogOpen(open)
        if (!open) {
            setServerError(null)
        }
    }, [])

    const handleRetryCloudflare = useCallback(async () => {
        if (!props.onRetryCloudflare || isRetryingCloudflare) {
            return
        }
        setIsRetryingCloudflare(true)
        try {
            await props.onRetryCloudflare()
        } finally {
            setIsRetryingCloudflare(false)
        }
    }, [isRetryingCloudflare, props])

    const displayError = error || props.error
    // Opening the hub lets the browser follow the redirect that the cached app shell hides.
    const redirected = displayError === AUTH_PROXY_REDIRECT_MESSAGE
    const hubOrigin = new URL(props.baseUrl || window.location.origin, window.location.href).origin
    const serverSummary = props.serverUrl ?? `${props.baseUrl} ${t('login.server.default')}`
    const title = isReconnecting ? 'Reconnecting to hub' : isBindMode ? t('login.bind.title') : t('login.title')
    const subtitle = isReconnecting ? 'Your saved sign-in will be retried automatically.' : t('login.subtitle')
    const submitLabel = isBindMode ? t('login.bind.submit') : t('login.submit')
    const showCloudflareActions = isCloudflareMode && !showTokenFallback

    return (
        <div className="relative h-full flex items-center justify-center p-4">
            {/* Language switcher */}
            <div className="absolute top-4 right-4">
                <LanguageSwitcher />
            </div>

            <div className="w-full max-w-sm space-y-6">
                {/* Header */}
                <div className="text-center space-y-2">
                    <div className="text-2xl font-semibold">{title}</div>
                    <div className="text-sm text-[var(--app-hint)]">
                        {subtitle}
                    </div>
                </div>

                {/* Form, Cloudflare Access actions, or reconnect prompt */}
                {isReconnecting ? (
                    <div className="space-y-4">
                        <p role="status" className="text-sm text-[var(--app-hint)] text-center">{props.error}</p>
                        <Button type="button" className="w-full" onClick={props.onReconnect}>Retry now</Button>
                        {props.onChooseHub ? <Button type="button" variant="secondary" className="w-full" onClick={props.onChooseHub}>Sign out and choose hub</Button> : null}
                    </div>
                ) : showCloudflareActions ? (
                    <div className="space-y-3">
                        {displayError && (
                            <div className="text-sm text-red-500 text-center">
                                {displayError}
                            </div>
                        )}

                        {props.cloudflareLogoutUrl ? (
                            <>
                                <p className="text-sm text-[var(--app-hint)] text-center">
                                    {t('login.cloudflare.switchAccountHint')}
                                </p>
                                <Button asChild size="lg" className="w-full">
                                    <a href={props.cloudflareLogoutUrl}>{t('login.cloudflare.switchAccount')}</a>
                                </Button>
                            </>
                        ) : (
                            <button
                                type="button"
                                onClick={props.onReauthenticateCloudflare}
                                disabled={!props.onReauthenticateCloudflare || isRetryingCloudflare}
                                className="w-full py-2.5 rounded-lg bg-[var(--app-button)] text-[var(--app-button-text)] font-medium disabled:opacity-50 hover:opacity-90 transition-opacity inline-flex items-center justify-center gap-2"
                            >
                                {t('login.cloudflare.signIn')}
                            </button>
                        )}

                        <button
                            type="button"
                            onClick={() => void handleRetryCloudflare()}
                            disabled={!props.onRetryCloudflare || isRetryingCloudflare}
                            aria-busy={isRetryingCloudflare}
                            className="w-full py-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] font-medium disabled:opacity-50 hover:opacity-90 transition-opacity inline-flex items-center justify-center gap-2"
                        >
                            {isRetryingCloudflare ? (
                                <>
                                    <Spinner size="sm" label={null} />
                                    {t('login.cloudflare.retrying')}
                                </>
                            ) : (
                                t('login.cloudflare.retry')
                            )}
                        </button>

                        {props.onLogin && (
                            <div className="text-center">
                                <button
                                    type="button"
                                    onClick={() => setShowTokenFallback(true)}
                                    className="text-xs text-[var(--app-hint)] underline hover:text-[var(--app-fg)]"
                                >
                                    {t('login.cloudflare.useToken')}
                                </button>
                            </div>
                        )}
                    </div>
                ) : (
                    <form onSubmit={handleSubmit} className="space-y-4">
                        <div>
                            <input
                                type="password"
                                value={accessToken}
                                onChange={(e) => setAccessToken(e.target.value)}
                                placeholder={t('login.placeholder')}
                                autoComplete="current-password"
                                disabled={isLoading}
                                className="w-full px-3 py-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] focus:border-transparent disabled:opacity-50"
                            />
                        </div>

                        {displayError && (
                            <div className="text-sm text-red-500 text-center">
                                {redirected ? t('login.error.redirected') : displayError}
                            </div>
                        )}

                        {!isBindMode && redirected && (
                            <Button
                                type="button"
                                variant="secondary"
                                className="w-full"
                                onClick={() => openAuthProxySignIn(hubOrigin)}
                            >
                                {t('login.redirect.open', { host: new URL(hubOrigin).host })}
                            </Button>
                        )}

                        <button
                            type="submit"
                            disabled={isLoading || isPasskeyLoading || !accessToken.trim()}
                            aria-busy={isLoading}
                            className="w-full py-2.5 rounded-lg bg-[var(--app-button)] text-[var(--app-button-text)] font-medium disabled:opacity-50 hover:opacity-90 transition-opacity inline-flex items-center justify-center gap-2"
                        >
                            {isLoading ? (
                                <>
                                    <Spinner size="sm" label={null} className="text-[var(--app-button-text)]" />
                                    {isBindMode ? t('login.bind.submitting') : t('login.submitting')}
                                </>
                            ) : (
                                submitLabel
                            )}
                        </button>

                        {canUsePasskey && (
                            <>
                                <div className="flex items-center gap-3 text-xs text-[var(--app-hint)]">
                                    <div className="h-px flex-1 bg-[var(--app-border)]" />
                                    {t('login.passkey.or')}
                                    <div className="h-px flex-1 bg-[var(--app-border)]" />
                                </div>
                                <Button
                                    type="button"
                                    variant="secondary"
                                    className="w-full"
                                    disabled={isLoading || isPasskeyLoading}
                                    aria-busy={isPasskeyLoading}
                                    onClick={() => void handlePasskeyLogin()}
                                >
                                    {isPasskeyLoading && <Spinner size="sm" label={null} />}
                                    {t('login.passkey.submit')}
                                </Button>
                            </>
                        )}

                        {isCloudflareMode && (
                            <div className="text-center">
                                <button
                                    type="button"
                                    onClick={() => setShowTokenFallback(false)}
                                    className="text-xs text-[var(--app-hint)] underline hover:text-[var(--app-fg)]"
                                >
                                    {t('login.cloudflare.backToSso')}
                                </button>
                            </div>
                        )}
                    </form>
                )}
                {/* Help links */}
                {!isBindMode && (
                    <div className="flex items-center justify-between text-xs text-[var(--app-hint)]">
                        <a href="https://hapi.run/docs" target="_blank" rel="noopener noreferrer" className="underline hover:text-[var(--app-fg)]">
                            {t('login.help')}
                        </a>
                        {!isReconnecting && <Dialog open={isServerDialogOpen} onOpenChange={handleServerDialogOpenChange}>
                            <DialogTrigger asChild>
                                <button type="button" className="underline hover:text-[var(--app-fg)]">
                                    Hub {props.serverUrl ? `${t('login.server.custom')}` : `${t('login.server.default')}`}
                                </button>
                            </DialogTrigger>
                            <DialogContent className="max-w-md">
                                <DialogHeader>
                                    <DialogTitle>{t('login.server.title')}</DialogTitle>
                                    <DialogDescription>
                                        {t('login.server.description')}
                                    </DialogDescription>
                                </DialogHeader>
                                <form onSubmit={handleSaveServer} className="space-y-4">
                                    <div className="text-xs text-[var(--app-hint)]">
                                        {t('login.server.current')} {serverSummary}
                                    </div>
                                    <div className="space-y-2">
                                        <label className="text-xs font-medium">{t('login.server.origin')}</label>
                                        <input
                                            type="url"
                                            value={serverInput}
                                            onChange={(e) => {
                                                setServerInput(e.target.value)
                                                setServerError(null)
                                            }}
                                            placeholder={t('login.server.placeholder')}
                                            className="w-full px-3 py-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-[var(--app-fg)] placeholder:text-[var(--app-hint)] focus:outline-none focus:ring-2 focus:ring-[var(--app-button)] focus:border-transparent"
                                        />
                                        <div className="text-[11px] text-[var(--app-hint)]">
                                            {t('login.server.hint')}
                                        </div>
                                    </div>

                                    {serverError && (
                                        <div className="text-sm text-red-500">
                                            {serverError}
                                        </div>
                                    )}

                                    <div className="flex items-center justify-end gap-2">
                                        {props.serverUrl && (
                                            <Button type="button" variant="outline" onClick={handleClearServer}>
                                                {t('login.server.useSameOrigin')}
                                            </Button>
                                        )}
                                        <Button type="submit">
                                            {t('login.server.save')}
                                        </Button>
                                    </div>
                                </form>
                            </DialogContent>
                        </Dialog>}
                    </div>
                )}
            </div>

            {/* Footer */}
            <div className="absolute bottom-4 left-0 right-0 text-center text-xs text-[var(--app-hint)] space-y-1">
                <div>{t('login.footer')} <span className="text-red-500">♥</span> {t('login.footer.for')}</div>
                <div>{t('login.footer.copyright')} {new Date().getFullYear()} HAPI</div>
            </div>
        </div>
    )
}
