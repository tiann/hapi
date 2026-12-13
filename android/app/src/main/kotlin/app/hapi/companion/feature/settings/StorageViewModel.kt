package app.hapi.companion.feature.settings

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Transport seam (`HapiApi.getSqliteStorageUsage`) for JVM tests. */
fun interface StorageGateway {
    suspend fun sqliteUsage(): SqliteStorageUsageResponse
}

sealed interface StorageUiState {
    data object Loading : StorageUiState

    data class Error(
        val message: String?,
        /** 403: non-owner namespace (mirror of the usage screen). */
        val isForbidden: Boolean,
    ) : StorageUiState

    data class Data(
        val usage: SqliteStorageUsageResponse,
        val isRefreshing: Boolean = false,
        /**
         * A failed *refresh* while the last snapshot stays up (web
         * `storage.tsx`: the error row and `query.data` render together).
         * Null while no refresh failed.
         */
        val refreshError: String? = null,
    ) : StorageUiState
}

/**
 * Storage-dashboard state: initial load + explicit refresh (web parity —
 * `retry: false`, errors never wipe the last snapshot).
 *
 * Web parity notes:
 * - a failed refresh keeps the old chart and shows the error next to it
 *   (`Data(usage, refreshError=…)`); only the *initial* load failure (or a
 *   refresh that answers 403 — the identity lost owner) drops the snapshot:
 *   a cross-permission picture must not linger (`Error(isForbidden=true)`).
 */
class StorageViewModel(
    private val gateway: StorageGateway,
    private val scope: CoroutineScope,
) {

    private val mutableState = MutableStateFlow<StorageUiState>(StorageUiState.Loading)

    val state: StateFlow<StorageUiState> = mutableState.asStateFlow()

    private var loadJob: Job? = null

    fun start() {
        if (loadJob == null) refresh()
    }

    fun refresh() {
        if ((mutableState.value as? StorageUiState.Data)?.isRefreshing == true) return
        loadJob?.cancel()
        val hadSnapshot = (mutableState.value as? StorageUiState.Data)?.usage
        mutableState.value = when (val current = mutableState.value) {
            is StorageUiState.Data -> current.copy(isRefreshing = true, refreshError = null)
            else -> StorageUiState.Loading
        }
        loadJob = scope.launch {
            mutableState.value = try {
                StorageUiState.Data(gateway.sqliteUsage())
            } catch (cancellation: CancellationException) {
                // A cancelled refresh is superseded (its canceller owns the
                // state it already flipped); leave the state alone.
                throw cancellation
            } catch (e: Exception) {
                val forbidden = (e as? ApiError)?.status == 403
                if (hadSnapshot != null && !forbidden) {
                    // Weak-network refresh: old picture + the reason (web's
                    // `query.error` row next to `query.data`).
                    StorageUiState.Data(hadSnapshot, refreshError = e.message)
                } else {
                    StorageUiState.Error(
                        message = e.message,
                        isForbidden = forbidden,
                    )
                }
            }
        }
    }
}
