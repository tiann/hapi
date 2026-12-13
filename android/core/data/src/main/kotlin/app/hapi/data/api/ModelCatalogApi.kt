package app.hapi.data.api

import app.hapi.protocol.wire.AddModelCatalogModelRequest
import app.hapi.protocol.wire.ModelCallAuditResponse
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.SetModelCatalogModelsShownRequest
import app.hapi.protocol.wire.UpdateModelCatalogModelRequest
import app.hapi.protocol.wire.UpdateModelCatalogSourceRequest

/** REST surface for `/api/model-catalog` (`HapiApi` implements this). */
interface ModelCatalogApi {
    suspend fun getModelCatalog(): ModelCatalogStatusResponse
    suspend fun getModelCatalogCalls(machineId: String): ModelCallAuditResponse
    suspend fun updateModelCatalogSource(sourceId: String, request: UpdateModelCatalogSourceRequest): ModelCatalogStatusResponse
    suspend fun addModelCatalogModel(request: AddModelCatalogModelRequest): ModelCatalogStatusResponse
    suspend fun updateModelCatalogModel(modelId: String, request: UpdateModelCatalogModelRequest): ModelCatalogStatusResponse
    suspend fun setModelCatalogModelsShown(request: SetModelCatalogModelsShownRequest): ModelCatalogStatusResponse
    suspend fun discoverModelCatalogSource(sourceId: String): ModelCatalogStatusResponse

    /** Reads every online machine again: the list is what they have now (web `recollectModelCatalog`). */
    suspend fun recollectModelCatalog(): ModelCatalogStatusResponse
    suspend fun recollectModelCatalogMachine(machineId: String): ModelCatalogStatusResponse
    suspend fun probeModelCatalogMachine(machineId: String): ModelCatalogStatusResponse
    suspend fun deleteModelCatalogSource(sourceId: String): ModelCatalogStatusResponse
    suspend fun deleteModelCatalogMachine(machineId: String): ModelCatalogStatusResponse
    suspend fun acknowledgeModelCatalogUnreadable(): ModelCatalogStatusResponse
    suspend fun deleteModelCatalogModel(modelId: String): ModelCatalogStatusResponse
    suspend fun deleteModelCatalog(): ModelCatalogStatusResponse
}
