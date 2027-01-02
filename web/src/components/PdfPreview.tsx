import { useTranslation } from '@/lib/use-translation'

/**
 * Shows a PDF blob URL in the browser's own viewer. Browsers without an inline
 * viewer (Android Chrome) report `pdfViewerEnabled === false` and only get the
 * link, which hands the file to the system viewer. The iframe is not sandboxed
 * because Chrome refuses to load its PDF viewer in a sandboxed frame; callers
 * must pass a blob typed `application/pdf`, which never runs as a HAPI page.
 */
export function PdfPreview(props: { src: string; fileName: string }) {
    const { t } = useTranslation()

    return (
        // Share Turn snapshots cannot reuse a blob URL or capture a viewer, so they leave this out.
        <div data-hapi-share-action="true" className="flex w-full flex-col gap-2">
            <a
                href={props.src}
                target="_blank"
                rel="noopener noreferrer"
                className="self-end rounded px-2 py-1 text-xs text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
            >
                {t('file.page.htmlOpenInNewWindow')}
            </a>
            {navigator.pdfViewerEnabled !== false ? (
                <iframe
                    // Chrome's thumbnail sidebar would take half of a chat card.
                    src={`${props.src}#navpanes=0`}
                    title={props.fileName}
                    className="block h-[75dvh] w-full rounded-md border border-[var(--app-border)] bg-white"
                />
            ) : null}
        </div>
    )
}
