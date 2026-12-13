package app.hapi.companion.feature.files

import app.hapi.data.api.HapiApi
import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.ListDirectoryResponse

/**
 * The git/files REST surface the files feature consumes — a seam over
 * [HapiApi] so [FilesViewModel]/[FileViewerViewModel] tests run against fakes
 * (same pattern as `NewSessionGateway`). All six endpoints are RPC-wrapped:
 * check `success` on the body; transport failures throw.
 */
interface FilesGateway {
    suspend fun gitStatus(sessionId: String): GitCommandResponse
    suspend fun gitDiffNumstat(sessionId: String, staged: Boolean): GitCommandResponse
    suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?): GitCommandResponse

    /** The file read, unbounded (`GET /api/sessions/:id/file?path=`). */
    suspend fun readFile(sessionId: String, path: String): FileReadResponse

    /**
     * The same read with a per-asset ceiling — web
     * `api.readSessionFile(sessionId, path, MAX_ASSET_FILE_BYTES)`, carried to
     * the hub as `?maxBytes=` (`boundedFileReadSchema`: 1…10 MiB). The HTML
     * preview passes its 4 MiB cap ([FileViewerViewModel.HTML_PREVIEW_MAX_ASSET_BYTES]).
     *
     * Additive on purpose: the default body is the plain [readFile], so a
     * fake that only implements [readFile] still compiles and still serves
     * assets — it simply cannot see the cap.
     */
    suspend fun readFileBounded(sessionId: String, path: String, maxBytes: Long): FileReadResponse =
        readFile(sessionId, path)

    suspend fun searchFiles(sessionId: String, query: String, limit: Int): FileSearchResponse

    /** [path] is relative to the session root; null lists the root itself. */
    suspend fun listDirectory(sessionId: String, path: String?): ListDirectoryResponse
}

class ApiFilesGateway(private val api: HapiApi) : FilesGateway {
    override suspend fun gitStatus(sessionId: String): GitCommandResponse =
        api.getGitStatus(sessionId)

    override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean): GitCommandResponse =
        api.getGitDiffNumstat(sessionId, staged)

    override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?): GitCommandResponse =
        api.getGitDiffFile(sessionId, path, staged)

    override suspend fun readFile(sessionId: String, path: String): FileReadResponse =
        api.readSessionFile(sessionId, path)

    override suspend fun readFileBounded(sessionId: String, path: String, maxBytes: Long): FileReadResponse =
        api.readSessionFile(sessionId, path, maxBytes)

    override suspend fun searchFiles(sessionId: String, query: String, limit: Int): FileSearchResponse =
        api.searchSessionFiles(sessionId, query, limit)

    override suspend fun listDirectory(sessionId: String, path: String?): ListDirectoryResponse =
        api.listSessionDirectory(sessionId, path)
}
