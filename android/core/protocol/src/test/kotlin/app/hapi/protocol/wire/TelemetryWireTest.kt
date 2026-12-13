package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TelemetryWireTest {

    // ── sanitizeTelemetryText (redaction net + truncation) ────────────────────

    @Test
    fun `redacts bearer tokens`() {
        assertEquals(
            "auth Bearer [redacted] failed",
            TelemetryContract.sanitizeTelemetryText("auth Bearer abc123.DEF-ghi_okm1234 failed"),
        )
    }

    @Test
    fun `redacts sk style keys`() {
        assertEquals("key sk-[redacted] leaked", TelemetryContract.sanitizeTelemetryText("key sk-abc123def789 leaked"))
    }

    @Test
    fun `redacts jwt shaped strings`() {
        assertEquals(
            "header [redacted-jwt] used",
            TelemetryContract.sanitizeTelemetryText(
                "header eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c used",
            ),
        )
    }

    @Test
    fun `redacts bare jwt-like long tokens`() {
        assertEquals("token [redacted-jwt]", TelemetryContract.sanitizeTelemetryText("token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"))
    }

    @Test
    fun `redacts token query values`() {
        assertEquals(
            "GET /a?token=[redacted] done",
            TelemetryContract.sanitizeTelemetryText("GET /a?token=supersecretvalue done"),
        )
    }

    @Test
    fun `truncates to the cap after redaction`() {
        val long = "x".repeat(TelemetryContract.MAX_MESSAGE_HEAD + 50)
        assertEquals(TelemetryContract.MAX_MESSAGE_HEAD, TelemetryContract.sanitizeTelemetryText(long).length)
    }

    @Test
    fun `custom cap is honored`() {
        assertEquals(5, TelemetryContract.sanitizeTelemetryText("abcdefgh", 5).length)
    }

    // ── normalizeApiPath ──────────────────────────────────────────────────────

    @Test
    fun `strips the whole query string`() {
        assertEquals(
            "/api/sessions/list",
            TelemetryContract.normalizeApiPath("GET", "/api/sessions/list?token=abc&limit=10"),
        )
    }

    @Test
    fun `strips the fragment`() {
        assertEquals("/api/sessions/x", TelemetryContract.normalizeApiPath("GET", "/api/sessions/x#frag"))
    }

    @Test
    fun `folds uuid segments to id`() {
        assertEquals(
            "/api/sessions/:id/messages",
            TelemetryContract.normalizeApiPath("GET", "/api/sessions/6f9619ff-8b86-d011-b42d-00cf4fc964ff/messages"),
        )
    }

    @Test
    fun `folds long hex and long numeric segments`() {
        assertEquals("/api/x/:id/y/:id", TelemetryContract.normalizeApiPath("GET", "/api/x/0123456789abcdef01234567/y/4711000"))
    }

    @Test
    fun `keeps short segments and words intact`() {
        assertEquals("/api/features", TelemetryContract.normalizeApiPath("GET", "/api/features"))
    }

    @Test
    fun `collapses one trailing slash but not the root`() {
        assertEquals("/api/sessions", TelemetryContract.normalizeApiPath("GET", "/api/sessions/"))
        assertEquals("/", TelemetryContract.normalizeApiPath("GET", "/"))
    }

    @Test
    fun `caps the template at 256 chars`() {
        val long = "/" + List(300) { "seg$it" }.joinToString("/")
        assertEquals(256, TelemetryContract.normalizeApiPath("GET", long).length)
    }

    // ── fingerprint (djb2, UTF-16 code units like the JS original) ────────────

    @Test
    fun `renders a name-prefixed hex digest`() {
        val value = TelemetryContract.fingerprint("cli-rpc")
        assertTrue(value.startsWith("cli-rpc:"))
        assertTrue(value.substringAfter(':').all { it in "0123456789abcdef" })
    }

    @Test
    fun `detail changes the hash`() {
        assertTrue(TelemetryContract.fingerprint("n", "a") != TelemetryContract.fingerprint("n", "b"))
    }

    @Test
    fun `long names are capped at 64 chars total 120`() {
        val value = TelemetryContract.fingerprint("n".repeat(200), "d".repeat(200))
        assertTrue(value.length <= TelemetryContract.MAX_FINGERPRINT)
        assertTrue(value.startsWith("n".repeat(64) + ":"))
    }

    // ── ts plausibility ──────────────────────────────────────────────────────

    @Test
    fun `rejects pre-2000 and far-future timestamps`() {
        val now = 1_767_225_600_000L // 2026-01-01
        assertFalse(TelemetryContract.isPlausibleTs(0L, now))
        assertFalse(TelemetryContract.isPlausibleTs(1e15.toLong(), now))
        assertTrue(TelemetryContract.isPlausibleTs(now, now))
        assertTrue(TelemetryContract.isPlausibleTs(now + 366L * 86_400_000L, now))
        assertFalse(TelemetryContract.isPlausibleTs(now + 400L * 86_400_000L, now))
    }

    // ── level + domain parsing ───────────────────────────────────────────────

    @Test
    fun `levels clamp from raw ints`() {
        assertEquals(TelemetryLevel.OFF, TelemetryLevel.fromValue(null))
        assertEquals(TelemetryLevel.OFF, TelemetryLevel.fromValue(0))
        assertEquals(TelemetryLevel.OFF, TelemetryLevel.fromValue(-3))
        assertEquals(TelemetryLevel.METADATA, TelemetryLevel.fromValue(1))
        assertEquals(TelemetryLevel.DETAILED, TelemetryLevel.fromValue(2))
        assertEquals(TelemetryLevel.DEBUG, TelemetryLevel.fromValue(3))
        assertEquals(TelemetryLevel.DEBUG, TelemetryLevel.fromValue(9))
        assertEquals(TelemetryDomain.UX, TelemetryDomain.fromWireId("ux"))
        assertNull(TelemetryDomain.fromWireId("nope"))
    }

    // ── kind registry ────────────────────────────────────────────────────────

    @Test
    fun `registry carries the web domains and min levels`() {
        assertEquals(TelemetryDomain.UX, TelemetryKinds.spec("session_open")?.domain)
        assertEquals(1, TelemetryKinds.spec("session_open")?.minLevel)
        assertEquals(2, TelemetryKinds.spec("session_pause_resume")?.minLevel)
        assertEquals(TelemetryDomain.DIAG, TelemetryKinds.spec("send_stall")?.domain)
        assertEquals(TelemetryDomain.PERF, TelemetryKinds.spec("http")?.domain)
        assertEquals(2, TelemetryKinds.spec("web_vital")?.minLevel)
        assertNull(TelemetryKinds.spec("not_a_kind"))
    }

    // ── wire encoding round-trips through HapiJson ───────────────────────────

    @Test
    fun `batch encodes and decodes with absent optionals`() {
        val batch = TelemetryBatchWire(
            device = TelemetryDeviceWire(id = "d1", kind = "berry", origin = "direct"),
            appVersion = "1.2.3",
            events = listOf(
                TelemetryEventWire(
                    id = "e1", ts = 1_767_225_600_000L, seq = 0,
                    domain = "ux", kind = "session_open", level = 1,
                    sessionId = "s1",
                ),
            ),
            meta = TelemetryBatchMetaWire(droppedOldest = 2),
        )
        val encoded = HapiJson.encodeToString(TelemetryBatchWire.serializer(), batch)
        val decoded = HapiJson.decodeFromString(TelemetryBatchWire.serializer(), encoded)
        assertEquals(batch, decoded)
        assertTrue(encoded.contains("\"schema\":1"))
        // Explicit nulls stay off the wire.
        assertFalse(encoded.contains("\"dev\""))
        assertFalse(encoded.contains("\"severity\""))
    }
}
