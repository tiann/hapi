import { useCallback, useEffect, useRef, useState, type ComponentPropsWithoutRef, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode, type SyntheticEvent, type WheelEvent } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { useRouter } from '@tanstack/react-router'
import { ArrowLeftIcon, ArrowRightIcon, CloseIcon, MinusIcon, PlusIcon } from '@/components/icons'
import { useHeicFallback } from '@/hooks/useHeicFallback'
import { formatFileSize } from '@/lib/file-metadata'

const MIN_IMAGE_SCALE = 0.25
const MAX_IMAGE_SCALE = 8
const IMAGE_SCALE_STEP = 0.25
const BACKDROP_CLICK_MAX_MOVEMENT = 4

function clampImageScale(value: number): number {
    return Math.min(MAX_IMAGE_SCALE, Math.max(MIN_IMAGE_SCALE, value))
}

type ImagePoint = { x: number; y: number }

type PreviewImage = {
    src: string
    fileName: string
    label: string
    fileSize?: number
}

type ImageDimensions = {
    src: string
    width: number
    height: number
}

type ImagePreviewThumbnailProps = Omit<
    ComponentPropsWithoutRef<'img'>,
    'src' | 'alt' | 'className' | 'style' | 'draggable' | 'loading' | 'referrerPolicy' | 'onLoad' | 'onError'
>

function getPointDistance(a: ImagePoint, b: ImagePoint): number {
    return Math.hypot(a.x - b.x, a.y - b.y)
}

function getPointCenter(a: ImagePoint, b: ImagePoint): ImagePoint {
    return {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2
    }
}

function parseFileSize(value: string | undefined): number | undefined {
    if (value === undefined) return undefined
    const fileSize = Number(value)
    return Number.isFinite(fileSize) && fileSize >= 0 ? fileSize : undefined
}

export function ImagePreview(props: {
    src: string
    fileName: string
    label: string
    buttonClassName?: string
    buttonStyle?: CSSProperties
    imageClassName?: string
    imageStyle?: CSSProperties
    caption?: ReactNode
    galleryId?: string
    fileSize?: number
    disabled?: boolean
    autoFocusTrigger?: boolean
    loading?: ComponentPropsWithoutRef<'img'>['loading']
    referrerPolicy?: ComponentPropsWithoutRef<'img'>['referrerPolicy']
    thumbnailProps?: ImagePreviewThumbnailProps
    onThumbnailLoad?: (event: SyntheticEvent<HTMLImageElement>) => void
    onThumbnailError?: (event: SyntheticEvent<HTMLImageElement>) => void
    onTriggerPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void
    onTriggerContextMenu?: (event: MouseEvent<HTMLButtonElement>) => void
    onTriggerClick?: (event: MouseEvent<HTMLButtonElement>) => void
    /** `src` is a media URL from the hub, so HEIC may be fetched and decoded. */
    fromHub?: boolean
}) {
    const router = useRouter({ warn: false })
    const image = useHeicFallback(props.src, props.onThumbnailError, props.fromHub)
    const [viewerOpen, setViewerOpen] = useState(false)
    const [previewImages, setPreviewImages] = useState<PreviewImage[]>([])
    const [previewIndex, setPreviewIndex] = useState(0)
    const [imageDimensions, setImageDimensions] = useState<ImageDimensions | null>(null)
    const [scale, setScale] = useState(1)
    const [offset, setOffset] = useState({ x: 0, y: 0 })
    const triggerRef = useRef<HTMLButtonElement | null>(null)
    const scaleRef = useRef(scale)
    const offsetRef = useRef(offset)
    const activePointersRef = useRef(new Map<number, ImagePoint>())
    const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null)
    const pinchRef = useRef<{ startDistance: number; startScale: number; startCenter: ImagePoint; origin: ImagePoint } | null>(null)
    const backdropPressRef = useRef<{ pointerId: number; x: number; y: number } | null>(null)

    // Callers that replace a focused element with this trigger (e.g. an image retry) ask for
    // focus once the trigger becomes interactive, so keyboard navigation is not lost.
    useEffect(() => {
        if (props.autoFocusTrigger) triggerRef.current?.focus({ preventScroll: true })
    }, [props.autoFocusTrigger])

    const stopEvent = useCallback((event: SyntheticEvent) => {
        event.stopPropagation()
    }, [])

    const openViewer = useCallback((event: MouseEvent<HTMLButtonElement>) => {
        event.preventDefault()
        event.stopPropagation()
        const galleryId = props.galleryId ?? ''
        const triggers = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-image-preview-trigger]'))
            .filter((trigger) => !trigger.disabled && (trigger.dataset.imagePreviewGallery ?? '') === galleryId)
        const images = triggers.flatMap((trigger): PreviewImage[] => {
            const image = trigger.querySelector('img')
            if (!image) return []
            return [{
                src: image.getAttribute('src') ?? image.src,
                fileName: trigger.dataset.imagePreviewFileName ?? image.alt,
                label: trigger.dataset.imagePreviewLabel ?? image.alt,
                fileSize: parseFileSize(trigger.dataset.imagePreviewFileSize)
            }]
        })
        const index = triggers.indexOf(event.currentTarget)
        setPreviewImages(images)
        setPreviewIndex(index >= 0 ? index : 0)
        setViewerOpen(true)
    }, [props.galleryId])

    const handleTriggerPointerDown = useCallback((event: PointerEvent<HTMLButtonElement>) => {
        props.onTriggerPointerDown?.(event)
        stopEvent(event)
    }, [props.onTriggerPointerDown, stopEvent])

    const handleTriggerClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
        if (props.disabled) return
        props.onTriggerClick?.(event)
        if (event.defaultPrevented) return
        openViewer(event)
    }, [openViewer, props.disabled, props.onTriggerClick])

    const updateScale = useCallback((next: number | ((current: number) => number)) => {
        setScale((current) => {
            const value = typeof next === 'function' ? next(current) : next
            scaleRef.current = value
            return value
        })
    }, [])

    const updateOffset = useCallback((next: ImagePoint) => {
        offsetRef.current = next
        setOffset(next)
    }, [])

    const resetView = useCallback(() => {
        updateScale(1)
        updateOffset({ x: 0, y: 0 })
    }, [updateOffset, updateScale])

    const closeViewer = useCallback(() => {
        setViewerOpen(false)
        activePointersRef.current.clear()
        dragRef.current = null
        pinchRef.current = null
        backdropPressRef.current = null
        resetView()
    }, [resetView])

    useEffect(() => {
        // Standalone previews (including component fixtures) need no router.
        if (!viewerOpen || !router) return

        // Consume Back at the overlay before it can leave the conversation.
        // No synthetic history entry is needed, so all other close paths leave
        // normal navigation intact. Unmounting also removes the blocker.
        return router.history.block({
            blockerFn: ({ action }) => {
                if (action !== 'BACK') return false
                closeViewer()
                return true
            },
            enableBeforeUnload: false,
        })
    }, [closeViewer, router, viewerOpen])

    const showPreview = useCallback((index: number) => {
        setPreviewIndex(index)
        resetView()
    }, [resetView])

    const zoomBy = useCallback((delta: number) => {
        updateScale((current) => clampImageScale(current + delta))
    }, [updateScale])

    const handleWheel = useCallback((event: WheelEvent<HTMLDivElement>) => {
        event.preventDefault()
        const delta = event.deltaY < 0 ? IMAGE_SCALE_STEP : -IMAGE_SCALE_STEP
        zoomBy(delta)
    }, [zoomBy])

    const beginPinch = useCallback(() => {
        const pointers = Array.from(activePointersRef.current.values())
        if (pointers.length < 2) return

        const [first, second] = pointers
        pinchRef.current = {
            startDistance: getPointDistance(first, second),
            startScale: scaleRef.current,
            startCenter: getPointCenter(first, second),
            origin: offsetRef.current
        }
        dragRef.current = null
    }, [])

    const handlePointerDown = useCallback((event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
        backdropPressRef.current = event.target === event.currentTarget
            ? { pointerId: event.pointerId, x: event.clientX, y: event.clientY }
            : null

        if (activePointersRef.current.size >= 2) {
            backdropPressRef.current = null
            beginPinch()
            return
        }

        dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: offsetRef.current.x,
            originY: offsetRef.current.y
        }
    }, [beginPinch])

    const handlePointerMove = useCallback((event: PointerEvent<HTMLDivElement>) => {
        if (!activePointersRef.current.has(event.pointerId)) return
        activePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })

        if (activePointersRef.current.size >= 2 && pinchRef.current) {
            const pointers = Array.from(activePointersRef.current.values())
            const [first, second] = pointers
            const distance = getPointDistance(first, second)
            const center = getPointCenter(first, second)
            const pinch = pinchRef.current
            const nextScale = pinch.startDistance > 0
                ? clampImageScale(pinch.startScale * (distance / pinch.startDistance))
                : pinch.startScale

            updateScale(nextScale)
            updateOffset({
                x: pinch.origin.x + center.x - pinch.startCenter.x,
                y: pinch.origin.y + center.y - pinch.startCenter.y
            })
            return
        }

        const drag = dragRef.current
        if (!drag || drag.pointerId !== event.pointerId) return
        updateOffset({
            x: drag.originX + event.clientX - drag.startX,
            y: drag.originY + event.clientY - drag.startY
        })
    }, [updateOffset, updateScale])

    const handlePointerUp = useCallback((event: PointerEvent<HTMLDivElement>) => {
        const backdropPress = backdropPressRef.current
        const moved = backdropPress
            ? Math.hypot(event.clientX - backdropPress.x, event.clientY - backdropPress.y)
            : Number.POSITIVE_INFINITY
        const shouldCloseFromBackdrop = event.type === 'pointerup'
            && backdropPress?.pointerId === event.pointerId
            && event.target === event.currentTarget
            && activePointersRef.current.size === 1
            && moved <= BACKDROP_CLICK_MAX_MOVEMENT

        activePointersRef.current.delete(event.pointerId)
        if (backdropPress?.pointerId === event.pointerId) {
            backdropPressRef.current = null
        }
        if (dragRef.current?.pointerId === event.pointerId) {
            dragRef.current = null
        }
        pinchRef.current = null

        const remainingPointer = activePointersRef.current.entries().next().value as [number, ImagePoint] | undefined
        if (remainingPointer) {
            dragRef.current = {
                pointerId: remainingPointer[0],
                startX: remainingPointer[1].x,
                startY: remainingPointer[1].y,
                originX: offsetRef.current.x,
                originY: offsetRef.current.y
            }
        }
        if (shouldCloseFromBackdrop) {
            closeViewer()
        }
    }, [closeViewer])

    useEffect(() => {
        if (!viewerOpen) return

        const handleKeyDown = (event: KeyboardEvent) => {
            // Modified keys belong to the browser, such as Ctrl/Cmd +/-/0 page zoom.
            if (event.ctrlKey || event.metaKey) return
            if (event.key === 'Escape') {
                closeViewer()
            }
            if (event.key === '0') {
                resetView()
            }
            if (event.key === '+' || event.key === '=') {
                zoomBy(IMAGE_SCALE_STEP)
            }
            if (event.key === '-') {
                zoomBy(-IMAGE_SCALE_STEP)
            }
            if (event.key === 'ArrowLeft' && previewIndex > 0) {
                showPreview(previewIndex - 1)
            }
            if (event.key === 'ArrowRight' && previewIndex < previewImages.length - 1) {
                showPreview(previewIndex + 1)
            }
        }

        window.addEventListener('keydown', handleKeyDown)
        return () => window.removeEventListener('keydown', handleKeyDown)
    }, [closeViewer, previewImages.length, previewIndex, resetView, showPreview, viewerOpen, zoomBy])

    const activePreview = previewImages[previewIndex] ?? {
        src: image.src,
        fileName: props.fileName,
        label: props.label,
        fileSize: props.fileSize
    }
    // The gallery snapshot may hold a HEIC source whose thumbnail is still converting.
    const activeImage = useHeicFallback(viewerOpen ? activePreview.src : '', undefined, props.fromHub)
    const activeImageDimensions = imageDimensions?.src === activePreview.src ? imageDimensions : null
    const activeImageFileSize = formatFileSize(activePreview.fileSize)
    const imageMetadata = [
        activeImageDimensions ? `${activeImageDimensions.width} × ${activeImageDimensions.height} px` : null,
        activeImageFileSize
    ].filter(Boolean).join(' · ')
    const hasMultiplePreviews = previewImages.length > 1

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                onPointerDown={handleTriggerPointerDown}
                onMouseDown={stopEvent}
                onTouchStart={stopEvent}
                onContextMenu={props.onTriggerContextMenu}
                onClick={handleTriggerClick}
                disabled={props.disabled}
                data-image-preview-trigger=""
                data-image-preview-file-name={props.fileName}
                data-image-preview-label={props.label}
                data-image-preview-gallery={props.galleryId ?? ''}
                data-image-preview-file-size={props.fileSize !== undefined ? String(props.fileSize) : undefined}
                // Contain the absolute sr-only filename inside this trigger.
                // Otherwise it can escape the chat viewport and make the app
                // root scroll when history navigation calls scrollIntoView.
                className={`relative ${props.buttonClassName ?? 'group flex min-h-[18rem] w-full items-center justify-center overflow-auto rounded-md border border-[var(--app-border)] bg-[var(--app-code-bg)] p-3 text-left'}`}
                style={props.buttonStyle}
                title={props.disabled ? 'Loading image' : 'Click to zoom'}
            >
                <img
                    {...props.thumbnailProps}
                    src={image.src}
                    alt={props.label}
                    aria-busy={image.converting || undefined}
                    loading={props.loading}
                    referrerPolicy={props.referrerPolicy}
                    className={props.imageClassName ?? 'max-h-[calc(100vh-14rem)] max-w-full object-contain transition-transform group-hover:scale-[1.01]'}
                    style={props.imageStyle}
                    draggable={false}
                    onLoad={props.onThumbnailLoad}
                    onError={image.onError}
                />
                {props.caption}
                <span className="sr-only">{props.fileName}</span>
            </button>

            <DialogPrimitive.Root
                open={viewerOpen}
                onOpenChange={(open) => {
                    if (!open) closeViewer()
                }}
            >
                <DialogPrimitive.Portal>
                    <DialogPrimitive.Content
                    className="pointer-events-auto fixed inset-0 z-[60] flex flex-col bg-black/90 text-white"
                    aria-label={activePreview.label}
                    aria-describedby={undefined}
                    data-image-preview-viewer=""
                    onCloseAutoFocus={(event) => {
                        event.preventDefault()
                        triggerRef.current?.focus()
                    }}
                    // Keep preview gestures from starting an ancestor's attachment drag.
                    onPointerDown={stopEvent}
                    // Portaled DOM events still follow React's logical tree. Stop
                    // clicks so viewer controls cannot activate an enclosing link.
                    onClick={stopEvent}
                >
                    <DialogPrimitive.Title className="sr-only">{activePreview.label}</DialogPrimitive.Title>
                    <div className="flex shrink-0 items-center gap-2 border-b border-white/10 bg-black/50 px-3 pb-2 pt-[calc(env(safe-area-inset-top)+0.5rem)] max-sm:gap-1">
                        <button
                            type="button"
                            onClick={closeViewer}
                            className="flex h-8 w-8 shrink-0 items-center justify-center rounded bg-white/10 hover:bg-white/20 max-sm:order-1"
                            title="Close"
                        >
                            <CloseIcon className="h-4 w-4" />
                        </button>
                        <div
                            data-image-preview-info="desktop"
                            className="flex min-w-0 flex-1 items-center gap-2 text-sm max-sm:hidden"
                        >
                            <span className="min-w-0 truncate font-medium">{activePreview.fileName}</span>
                            {imageMetadata ? (
                                <span className="shrink-0 whitespace-nowrap text-sm text-white/60">
                                    {imageMetadata}
                                </span>
                            ) : null}
                        </div>
                        <div
                            data-image-preview-controls=""
                            className="order-0 ml-auto flex shrink-0 items-center gap-2 max-sm:order-2 max-sm:gap-1"
                        >
                            <button
                                type="button"
                                onClick={() => zoomBy(-IMAGE_SCALE_STEP)}
                                className="flex h-8 w-8 items-center justify-center rounded bg-white/10 hover:bg-white/20 disabled:opacity-40"
                                disabled={scale <= MIN_IMAGE_SCALE}
                                title="Zoom out"
                            >
                                <MinusIcon className="h-4 w-4" />
                            </button>
                            <button
                                type="button"
                                onClick={resetView}
                                className="flex h-8 items-center justify-center rounded bg-white/10 px-3 text-sm hover:bg-white/20"
                                title="Reset zoom"
                            >
                                {Math.round(scale * 100)}%
                            </button>
                            <button
                                type="button"
                                onClick={() => zoomBy(IMAGE_SCALE_STEP)}
                                className="flex h-8 w-8 items-center justify-center rounded bg-white/10 hover:bg-white/20 disabled:opacity-40"
                                disabled={scale >= MAX_IMAGE_SCALE}
                                title="Zoom in"
                            >
                                <PlusIcon className="h-4 w-4" />
                            </button>
                            {hasMultiplePreviews ? (
                                <>
                                    <button
                                        type="button"
                                        onClick={() => showPreview(previewIndex - 1)}
                                        className="flex h-8 w-8 items-center justify-center rounded bg-white/10 text-lg hover:bg-white/20 disabled:opacity-40"
                                        disabled={previewIndex === 0}
                                        title="Previous image"
                                        aria-label="Previous image"
                                    >
                                        <ArrowLeftIcon className="h-4 w-4" />
                                    </button>
                                    <span className="min-w-10 text-center text-xs tabular-nums text-white/70">
                                        {previewIndex + 1} / {previewImages.length}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={() => showPreview(previewIndex + 1)}
                                        className="flex h-8 w-8 items-center justify-center rounded bg-white/10 text-lg hover:bg-white/20 disabled:opacity-40"
                                        disabled={previewIndex === previewImages.length - 1}
                                        title="Next image"
                                        aria-label="Next image"
                                    >
                                        <ArrowRightIcon className="h-4 w-4" />
                                    </button>
                                </>
                            ) : null}
                        </div>
                    </div>
                    <div
                        className="relative min-h-0 flex-1 cursor-grab touch-none overflow-hidden active:cursor-grabbing"
                        data-wheel-zoom
                        onWheel={handleWheel}
                        onPointerDown={handlePointerDown}
                        onPointerMove={handlePointerMove}
                        onPointerUp={handlePointerUp}
                        onPointerCancel={handlePointerUp}
                        onDoubleClick={resetView}
                    >
                        <img
                            src={activeImage.src}
                            alt={activePreview.label}
                            aria-busy={activeImage.converting || undefined}
                            onError={activeImage.onError}
                            draggable={false}
                            referrerPolicy={props.referrerPolicy}
                            onLoad={(event) => {
                                const { naturalWidth, naturalHeight } = event.currentTarget
                                if (naturalWidth > 0 && naturalHeight > 0) {
                                    setImageDimensions({
                                        src: activePreview.src,
                                        width: naturalWidth,
                                        height: naturalHeight
                                    })
                                }
                            }}
                            className="absolute left-1/2 top-1/2 max-h-full max-w-full select-none object-contain"
                            style={{
                                transform: `translate(calc(-50% + ${offset.x}px), calc(-50% + ${offset.y}px)) scale(${scale})`,
                                transformOrigin: 'center center'
                            }}
                        />
                    </div>
                    <div
                        data-image-preview-info="mobile"
                        className="hidden min-w-0 shrink-0 items-center gap-2 border-t border-white/10 bg-black/50 px-3 pb-[calc(env(safe-area-inset-bottom)+0.5rem)] pt-2 text-sm max-sm:flex max-sm:gap-1"
                    >
                        <span className="min-w-0 flex-1 truncate font-medium">{activePreview.fileName}</span>
                        {imageMetadata ? (
                            <span className="shrink-0 whitespace-nowrap text-sm text-white/60">
                                {imageMetadata}
                            </span>
                        ) : null}
                    </div>
                    </DialogPrimitive.Content>
                </DialogPrimitive.Portal>
            </DialogPrimitive.Root>
        </>
    )
}
