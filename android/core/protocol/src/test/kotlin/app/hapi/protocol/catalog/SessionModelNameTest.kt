package app.hapi.protocol.catalog

import kotlin.test.Test
import kotlin.test.assertEquals

/** Web `sessionModelName`: a stored value's model, without what only says where it runs. */
class SessionModelNameTest {

    @Test
    fun `a dsh pair names its model, a catalog value the model after the colon, anything else itself`() {
        assertEquals("made-up-model", ModelCatalog.sessionModelName("""["hapi-11111111","made-up-model"]"""))
        assertEquals("made-up-model", ModelCatalog.sessionModelName("""["deepseek-official","made-up-model"]"""))
        assertEquals("made-up-big", ModelCatalog.sessionModelName("src_aaaaaaaa:made-up-big"))
        assertEquals("made-up-big[1m]", ModelCatalog.sessionModelName("src_aaaaaaaa:made-up-big[1m]"))
        assertEquals("opus", ModelCatalog.sessionModelName("opus"))
        assertEquals("made-up-model", ModelCatalog.sessionModelName("made-up-model"))
        assertEquals("", ModelCatalog.sessionModelName(""))
        assertEquals("src_aaaaaaaa:", ModelCatalog.sessionModelName("src_aaaaaaaa:"))
    }
}
