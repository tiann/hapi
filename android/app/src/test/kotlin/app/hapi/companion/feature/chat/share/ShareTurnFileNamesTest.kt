package app.hapi.companion.feature.chat.share

import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class ShareTurnFileNamesTest {

    // ------------------------------------------------------- sanitizing --

    @Test fun illegalCharactersBecomeDashesWhileSpacesSurvive() {
        assertEquals(
            "My -chat- -hello-world",
            ShareTurnFileNames.sanitizeTitle("My <chat>: \"hello/world\"?"),
        )
    }

    @Test fun runsOfSpacesCollapseToOneSpace() {
        assertEquals("a b c", ShareTurnFileNames.sanitizeTitle("a   b c"))
    }

    @Test fun titlesWithoutUsableCharactersFallBack() {
        assertEquals("Shared turn", ShareTurnFileNames.sanitizeTitle(""))
        assertEquals("Shared turn", ShareTurnFileNames.sanitizeTitle("???"))
        assertEquals("Shared turn", ShareTurnFileNames.sanitizeTitle(" / "))
    }

    @Test fun edgeDashesAndDotsAreTrimmed() {
        assertEquals("chat", ShareTurnFileNames.sanitizeTitle("  -- chat -- .."))
    }

    @Test fun controlCharactersVanishWithoutLeavingDashes() {
        assertEquals("abc", ShareTurnFileNames.sanitizeTitle("a\u0000b\tc"))
    }

    @Test fun compatibilityNormalizationFoldsFullwidthText() {
        assertEquals("Hello world", ShareTurnFileNames.sanitizeTitle("Ｈｅｌｌｏ　ｗｏｒｌｄ"))
    }

    @Test fun veryLongTitlesAreCappedByCodePoints() {
        val title = "a".repeat(79) + "😀😀"
        val sanitized = ShareTurnFileNames.sanitizeTitle(title)
        assertEquals(80, sanitized.codePointCount(0, sanitized.length))
        // The cap lands between the two surrogate pairs instead of splitting one.
        assertEquals("a".repeat(79) + "😀", sanitized)
    }

    @Test fun longCjkTitlesAreCappedByUtf8Bytes() {
        // Eighty code points, 240 bytes: past a file name's usual 255-byte
        // limit once the prefix, stamp and extension are added.
        val sanitized = ShareTurnFileNames.sanitizeTitle("汉".repeat(80))
        assertEquals("汉".repeat(60), sanitized)
        assertEquals(180, sanitized.toByteArray(Charsets.UTF_8).size)
    }

    @Test fun theByteCapNeverSplitsACodePoint() {
        // 59 three-byte characters are 177 bytes: a euro sign fits, an emoji does not.
        assertEquals("汉".repeat(59) + "€", ShareTurnFileNames.sanitizeTitle("汉".repeat(59) + "€😀"))
        assertEquals("汉".repeat(59), ShareTurnFileNames.sanitizeTitle("汉".repeat(59) + "😀€"))
        // Four-byte characters are kept only while they fit whole: 45 of them.
        assertEquals("😀".repeat(45), ShareTurnFileNames.sanitizeTitle("😀".repeat(80)))
    }

    @Test fun everyFileNameFitsAFileNamesByteLimit() {
        val name = ShareTurnFileNames.shareImageFileName("汉".repeat(500), 1_800_000_000_000L, ZoneOffset.UTC)
        assertTrue(name.toByteArray(Charsets.UTF_8).size <= 255, "${name.toByteArray(Charsets.UTF_8).size} bytes")
        assertTrue(name.endsWith("-20270115080000.png"))
    }

    // ---------------------------------------------------------- naming --

    @Test fun fileNamesCombinePrefixTitleAndLocalStamp() {
        assertEquals(
            "HAPI-Release Notes-20270115080000.png",
            ShareTurnFileNames.shareImageFileName("Release Notes", 1_800_000_000_000L, ZoneOffset.UTC),
        )
    }

    @Test fun blankTitlesKeepTheFallbackSegment() {
        // The fallback title runs through the same pipeline as any title.
        assertEquals(
            "HAPI-Shared turn-20270115080000.png",
            ShareTurnFileNames.shareImageFileName("  ", 1_800_000_000_000L, ZoneOffset.UTC),
        )
    }

    @Test fun theStampFollowsTheProvidedZone() {
        val title = "Notes"
        assertEquals(
            "HAPI-Notes-20270115160000.png",
            ShareTurnFileNames.shareImageFileName(title, 1_800_000_000_000L, ZoneOffset.ofHours(8)),
        )
        val utc = ShareTurnFileNames.shareImageFileName(title, 1_800_000_000_000L, ZoneOffset.UTC)
        val ahead = ShareTurnFileNames.shareImageFileName(title, 1_800_000_000_000L, ZoneOffset.ofHours(8))
        assertNotEquals(utc, ahead)
        assertTrue(utc.endsWith(".png"))
    }
}
