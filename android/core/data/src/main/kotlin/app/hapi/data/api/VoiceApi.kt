package app.hapi.data.api

import app.hapi.protocol.wire.GeminiTokenResponse
import app.hapi.protocol.wire.QwenTokenResponse
import app.hapi.protocol.wire.TranscriptionCredentialStatus
import app.hapi.protocol.wire.TranscriptionCredentialsUpdate
import app.hapi.protocol.wire.VoiceBackendResponse
import app.hapi.protocol.wire.VoiceTokenResponse
import app.hapi.protocol.wire.VoicesResponse

/** REST surface for the `/api/voice` endpoints (`HapiApi` implements this). */
interface VoiceApi {
    suspend fun getVoiceBackend(): VoiceBackendResponse
    suspend fun getVoices(): VoicesResponse
    suspend fun getTranscriptionCredentials(): TranscriptionCredentialStatus
    suspend fun updateTranscriptionCredentials(update: TranscriptionCredentialsUpdate): TranscriptionCredentialStatus
    suspend fun postVoiceToken(agentId: String? = null): VoiceTokenResponse
    suspend fun postQwenToken(): QwenTokenResponse
    suspend fun postGeminiToken(): GeminiTokenResponse
}
