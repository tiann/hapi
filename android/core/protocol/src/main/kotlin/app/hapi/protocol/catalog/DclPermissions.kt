package app.hapi.protocol.catalog

import app.hapi.protocol.wire.DclPermissionMode

/** A missing catalog means legacy support. An explicit empty catalog permits nothing. */
object DclPermissions {
    val legacy = PermissionModes.DCL_LEGACY.map {
        DclPermissionMode(it.wireId, it.label, "", it == PermissionMode.Default)
    }

    fun resolve(advertised: List<DclPermissionMode>?): List<DclPermissionMode> =
        advertised?.filter { mode -> PermissionModes.DCL_NATIVE.any { it.wireId == mode.id } }
            ?.distinctBy { it.id } ?: legacy

    fun defaultId(modes: List<DclPermissionMode>): String? {
        return modes.firstOrNull { it.isDefault && it.id != "yolo" }?.id
            ?: modes.firstOrNull { it.id == "ask" }?.id
            ?: modes.firstOrNull { it.id != "yolo" && it.id != "bypass" }?.id
    }
}
