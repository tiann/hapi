package app.hapi.protocol.wire

import kotlinx.serialization.Serializable

/**
 * One background task as the hub reports it (`BackgroundTaskSchema`,
 * `shared/src/schemas.ts`). [id] is what the agent's completion notices name
 * (`<task-id>`); [description] is the command or its label.
 */
@Serializable
data class BackgroundTask(
    val id: String,
    val type: String = "",
    val description: String = "",
)
