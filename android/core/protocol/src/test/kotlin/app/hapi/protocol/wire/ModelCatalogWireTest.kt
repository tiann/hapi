package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive

class ModelCatalogWireTest {

    @Test
    fun `classifyModelCatalogState handles all hub states`() {
        assertNull(classifyModelCatalogState(null))
        assertEquals(
            ModelCatalogUiKind.BROKEN,
            classifyModelCatalogState(ModelCatalogStatusResponse(broken = "migration-failed")),
        )
        assertEquals(
            ModelCatalogUiKind.UNREADABLE,
            classifyModelCatalogState(ModelCatalogStatusResponse(unreadable = true)),
        )
        assertEquals(
            ModelCatalogUiKind.LIST,
            classifyModelCatalogState(ModelCatalogStatusResponse(catalog = ModelCatalogSnapshot())),
        )
        assertEquals(
            ModelCatalogUiKind.OFF,
            classifyModelCatalogState(ModelCatalogStatusResponse(disabled = true)),
        )
        assertEquals(
            ModelCatalogUiKind.EMPTY,
            classifyModelCatalogState(ModelCatalogStatusResponse(disabled = false)),
        )
        assertEquals(
            ModelCatalogUiKind.UNKNOWN,
            classifyModelCatalogState(ModelCatalogStatusResponse(disabled = null)),
        )
    }

    @Test
    fun `source and model patch requests omit absent fields and emit explicit null`() {
        val sourcePatch = UpdateModelCatalogSourceRequest(
            name = "Primary",
            fastModel = OptionalField.Present(""),
        ).toJsonObject()
        assertEquals(JsonPrimitive("Primary"), sourcePatch["name"])
        assertEquals(JsonNull, sourcePatch["fastModel"])
        assertNull(sourcePatch["baseUrl"])

        val modelPatch = UpdateModelCatalogModelRequest(
            name = OptionalField.Present(null),
            shownInPicker = true,
        ).toJsonObject()
        assertEquals(JsonNull, modelPatch["name"])
        assertEquals(JsonPrimitive(true), modelPatch["shownInPicker"])
        assertNull(modelPatch["claudeModel"])
    }

    @Test
    fun `modelCatalogMachinesNotReady ignores gone machines`() {
        val machines = listOf(
            ModelCatalogMachineStatus(
                machineId = "m1",
                name = "Home",
                online = true,
                capable = true,
                collectedAt = 100L,
                claude = ModelCatalogMachineAgentView("managed"),
                dsh = ModelCatalogMachineAgentView("routes"),
            ),
            ModelCatalogMachineStatus(
                machineId = "m2",
                name = "Office",
                online = false,
                capable = true,
                collectedAt = null,
                claude = ModelCatalogMachineAgentView("not-collected"),
                dsh = ModelCatalogMachineAgentView("not-collected"),
            ),
            ModelCatalogMachineStatus(
                machineId = "m3",
                name = "Gone",
                online = false,
                capable = false,
                collectedAt = null,
                gone = true,
                claude = ModelCatalogMachineAgentView("not-collected"),
                dsh = ModelCatalogMachineAgentView("not-collected"),
            ),
        )
        assertEquals(listOf("Office"), modelCatalogMachinesNotReady(machines))
    }
}
