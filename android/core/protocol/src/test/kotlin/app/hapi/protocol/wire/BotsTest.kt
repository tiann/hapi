package app.hapi.protocol.wire

import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive

class BotsTest {

    private fun sampleBot(
        id: String = "b1",
        name: String = "Ops",
        state: String = "active",
        machineOnline: Boolean = true,
        homeChatSessionId: String? = "s1",
        createdAt: Long = 100L,
    ) = BotSummary(
        id = id,
        name = name,
        machineId = "m1",
        homeDir = "~/.hapi/bots/ops",
        agent = "claude",
        homeChatSessionId = homeChatSessionId,
        state = state,
        createdAt = createdAt,
        updatedAt = createdAt,
        machineOnline = machineOnline,
    )

    @Test
    fun `botDisplayStatus and listableBots and botOwningSession mirror web rules`() {
        assertNull(botDisplayStatus(sampleBot(state = "archived")))
        assertEquals(BotStatusKey.RUNNING, botDisplayStatus(sampleBot(state = "active", machineOnline = true))?.key)
        assertEquals(BotStatusKey.MACHINE_OFFLINE, botDisplayStatus(sampleBot(state = "active", machineOnline = false))?.key)
        assertEquals(BotStatusKey.PAUSED, botDisplayStatus(sampleBot(state = "paused"))?.key)
        assertEquals(BotStatusKey.FAILED, botDisplayStatus(sampleBot(state = "failed"))?.key)

        val listed = listableBots(
            listOf(
                sampleBot(id = "old", createdAt = 10),
                sampleBot(id = "arch", state = "archived", createdAt = 999),
                sampleBot(id = "new", createdAt = 200),
            ),
        )
        assertEquals(listOf("new", "old"), listed.map { it.id })

        assertEquals("new", botOwningSession(listed + sampleBot(id = "fail", state = "failed", homeChatSessionId = "s-fail"), "s1")?.id)
        assertNull(botOwningSession(listOf(sampleBot(id = "fail", state = "failed", homeChatSessionId = "s-fail")), "s-fail"))
    }

    @Test
    fun `botHomeSlug and buildCreateBotRequest validate and construct payloads`() {
        assertEquals("release-manager", botHomeSlug("  Release Manager!  "))
        assertEquals("~/.hapi/bots/release-manager", previewBotHomeDir("Release Manager"))
        assertNull(previewBotHomeDir("!!!"))

        val errEmpty = assertIs<BuildCreateBotResult.Err>(buildCreateBotRequest(CreateBotDraft(name = "  ", machineId = "m1")))
        assertEquals(CreateBotDraftError.NAME_REQUIRED, errEmpty.error)

        val errNoSlug = assertIs<BuildCreateBotResult.Err>(buildCreateBotRequest(CreateBotDraft(name = "!!!", machineId = "m1")))
        assertEquals(CreateBotDraftError.NAME_SLUG, errNoSlug.error)

        val errHomeRoot = assertIs<BuildCreateBotResult.Err>(buildCreateBotRequest(CreateBotDraft(name = "Ops", machineId = "m1", homeDir = "~/")))
        assertEquals(CreateBotDraftError.HOME_DIR, errHomeRoot.error)

        val ok = assertIs<BuildCreateBotResult.Ok>(
            buildCreateBotRequest(
                CreateBotDraft(
                    name = "Release Manager",
                    purpose = "Watch CI",
                    machineId = "m1",
                    agent = "claude",
                    permissionMode = "bypassPermissions",
                    homeDir = "",
                ),
            ),
        )
        assertEquals("Release Manager", ok.request.name)
        assertEquals("Watch CI", ok.request.purpose)
        assertEquals("m1", ok.request.machineId)
        assertEquals("claude", ok.request.agent)
        assertEquals("bypassPermissions", ok.request.permissionMode)
        assertNull(ok.request.homeDir)
    }

    @Test
    fun `SyncEvents parses bots-changed and bot-items-changed and decodes responses`() {
        val changed = assertIs<SyncEvent.BotsChanged>(SyncEvents.parse("""{"type":"bots-changed","botId":"b1"}"""))
        assertEquals("b1", changed.botId)

        val items = assertIs<SyncEvent.BotItemsChanged>(
            SyncEvents.parse("""{"type":"bot-items-changed","sessionId":"s1","botId":"b1","itemId":"i2"}"""),
        )
        assertEquals("s1", items.sessionId)
        assertEquals("b1", items.botId)
        assertEquals("i2", items.itemId)

        val list = HapiJson.decodeFromString(
            BotListResponse.serializer(),
            """{"bots":[{"id":"b1","name":"Ops","machineId":"m1","homeDir":"~/.hapi/bots/ops","agent":"claude","state":"active","machineOnline":true,"counts":{"needsYou":2,"working":1,"workers":1}}]}""",
        )
        assertEquals(1, list.bots.size)
        assertEquals(2, list.bots.single().counts.needsYou)
    }

    @Test
    fun `splitBotItems snooze helpers validation and UpdateBotItemRequest json`() {
        val now = 1_700_000_000_000L
        val qItem = BotItem(id = "i1", botId = "b1", sessionId = "s1", number = 1, title = "Q", status = "needs_you")
        val snoozedItem = BotItem(id = "i2", botId = "b1", sessionId = "s1", number = 2, title = "Snoozed", status = "waiting", snoozedUntil = now + 60_000L)
        val workingItem = BotItem(id = "i3", botId = "b1", sessionId = "s1", number = 3, title = "Work", status = "working")
        val doneItem = BotItem(id = "i4", botId = "b1", sessionId = "s1", number = 4, title = "Done", status = "done")
        val needsYou = listOf(NeedsYouEntry(kind = "question", itemId = "i1", number = 1, title = "Q"))

        val split = splitBotItems(listOf(qItem, snoozedItem, workingItem, doneItem), needsYou)
        // Question item is on Needs you; unsnoozed sorts before snoozed.
        assertEquals(listOf("i3", "i2"), split.inProgress.map { it.id })
        assertEquals(listOf("i4"), split.done.map { it.id })

        assertTrue(isBotItemSnoozed(snoozedItem, now))
        assertFalse(isBotItemSnoozed(snoozedItem, now + 120_000L))
        assertEquals(now + SNOOZE_ONE_HOUR_MS, snoozeOneHourFrom(now))
        assertTrue(tomorrowNineAm(now, ZoneId.of("UTC")) > now)

        assertEquals(BotItemDraftError.TITLE_REQUIRED, validateBotItemTitle("  "))
        assertNull(validateBotItemTitle("Ship release"))
        assertEquals(BotItemDraftError.COMMENT_REQUIRED, validateBotItemComment(" "))
        assertNull(validateBotItemComment("Looks good"))

        assertEquals(BotWorkerActivity.BUSY, botWorkerActivity(BotWorker(sessionId = "w1", active = true, thinking = true)))
        assertEquals(BotWorkerActivity.STOPPED, botWorkerActivity(BotWorker(sessionId = "w1", active = false, thinking = true)))

        val unsnoozeJson = UpdateBotItemRequest(snoozedUntil = OptionalField.Present(null)).toJsonObject()
        assertEquals(JsonNull, unsnoozeJson["snoozedUntil"])
        assertNull(unsnoozeJson["status"])
        val statusJson = UpdateBotItemRequest(status = "done").toJsonObject()
        assertEquals(JsonPrimitive("done"), statusJson["status"])
        assertFalse("snoozedUntil" in statusJson)
    }
}
