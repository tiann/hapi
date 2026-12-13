package app.hapi.protocol.wire

import kotlinx.serialization.Serializable

/** Read-only projection of `GET /api/agent-model-config` for the Machines page. */
@Serializable
data class AgentModelConfigStatusResponse(
    val machines: List<AgentModelConfigMachineStatus> = emptyList(),
)

@Serializable
data class AgentModelConfigMachineStatus(
    val machineId: String,
    /** Keep unknown runner states forward-compatible. */
    val state: String,
)
