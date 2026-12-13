package app.hapi.companion.feature.chat.blocks

import app.hapi.companion.feature.chat.PermissionAction
import app.hapi.companion.feature.chat.PermissionRowOverride
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolPermission
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class QuestionAnswerDraftTest {
    private fun tool(name: String, input: String, status: String = "pending") = ChatToolCall(
        id = "q", name = name, state = "running", createdAt = 0, description = null,
        input = HapiJson.parseToJsonElement(input),
        permission = ToolPermission(id = "reply", status = status, presence = emptySet()),
    )

    private val twoQuestions = tool(
        "AskUserQuestion",
        """{"questions":[{"header":"Target","question":"Where?","options":[{"label":"staging"},{"label":"prod"}]},""" +
            """{"question":"Which checks?","multiSelect":true,"options":[{"label":"lint"},{"label":"test"}]}]}""",
    )

    /** Web `AskUserQuestionFooter`: a choice never moves to the next step; Next does, and only once the step is answered. */
    @Test fun aChoiceStaysOnItsStepAndSubmissionWaitsForEveryQuestion() {
        val form = QuestionAnswerForm(twoQuestions)
        var draft = QuestionAnswerDraft()
        assertFalse(draft.isAnswered(0, form))
        assertEquals(draft, draft.next(form)) // Unanswered pages never advance.

        draft = draft.select(1, 0, form)
        assertEquals(0, draft.currentPage(form))
        assertNull(draft.submission(form))

        draft = draft.next(form).select(0, 1, form).select(1, 1, form)
        assertEquals(1, draft.currentPage(form))
        assertEquals(
            PermissionAction.FlatAnswers(mapOf("0" to listOf("prod"), "1" to listOf("lint", "test"))),
            draft.submission(form),
        )
        assertEquals(0, draft.previous(form).currentPage(form))
    }

    /** Web `updateOtherText` / `toggleOption`: typing is choosing "Other"; an ordinary single choice sets it aside, and does not erase it. */
    @Test fun aTypedAnswerIsOtherAndAnOrdinaryChoiceSetsItAside() {
        val form = QuestionAnswerForm(twoQuestions)
        var draft = QuestionAnswerDraft().select(0, 0, form).previous(form).withText("  canary  ", 0, form)
        assertEquals(emptySet(), draft.selected(0))
        assertTrue(draft.showsText(0, form))
        assertTrue(draft.isAnswered(0, form))
        assertEquals(listOf("canary"), form.fields[0].values(draft.selected(0), draft.answerText(0, form)))

        draft = draft.select(1, 0, form)
        assertEquals("  canary  ", draft.text(0, form))
        assertFalse(draft.showsText(0, form))
        assertEquals(setOf(1), draft.selected(0))
        assertEquals(listOf("prod"), form.fields[0].values(draft.selected(0), draft.answerText(0, form)))

        // "Other" chosen again: the typed answer is the answer again.
        draft = draft.toggleOther(0, form)
        assertEquals(emptySet(), draft.selected(0))
        assertTrue(draft.showsText(0, form))
        assertTrue(draft.isAnswered(0, form))
    }

    /** Web `toggleOther`: of several choices it is one more to tick; where the form takes no typed answer there is no "Other" at all. */
    @Test fun otherIsOneMoreOfSeveralChoicesAndIsNotOfferedWhereTheFormTakesNoTypedAnswer() {
        val form = QuestionAnswerForm(twoQuestions)
        var draft = QuestionAnswerDraft().select(0, 0, form).next(form).select(0, 1, form)
        assertEquals(1, draft.currentPage(form))
        assertFalse(draft.showsText(1, form))
        draft = draft.toggleOther(1, form)
        assertTrue(draft.showsText(1, form))
        assertEquals(setOf(0), draft.selected(1), "the choices made stay")
        assertEquals(listOf("lint"), form.fields[1].values(draft.selected(1), draft.answerText(1, form)))
        assertFalse(draft.toggleOther(1, form).showsText(1, form))

        val closed = QuestionAnswerForm(
            tool(
                "AskUserQuestion",
                """{"questions":[{"header":"Region","question":"Which?","allowFreeText":false,"options":[{"label":"EU"}]}]}""",
            ),
        )
        assertFalse(closed.fields[0].allowsCustomAnswer)
        var typed = QuestionAnswerDraft().withText("elsewhere", 0, closed)
        assertTrue(typed.toggleOther(0, closed) == typed, "nothing to choose")
        assertEquals(listOf("EU"), typed.select(0, 0, closed).let { closed.fields[0].values(it.selected(0), it.answerText(0, closed)) })
    }

    /** Web `isAsyncRequestUserInput`: only a `request_user_input` that says `isBlocking: false` may be dismissed. */
    @Test fun onlyANonBlockingRequestUserInputIsDismissible() {
        val input = """{"questions":[{"id":"theme","question":"Which?","options":[{"label":"Light"}]}]}"""
        assertFalse(QuestionAnswerForm(tool("request_user_input", input)).dismissible)
        assertTrue(QuestionAnswerForm(tool("request_user_input", input.dropLast(1) + ""","isBlocking":false}""")).dismissible)
        assertFalse(QuestionAnswerForm(twoQuestions).dismissible)
    }

    @Test fun selectingOffPageIsIgnored() {
        val form = QuestionAnswerForm(twoQuestions)
        val draft = QuestionAnswerDraft()
        assertEquals(draft, draft.select(0, 1, form))
    }

    @Test fun requestUserInputOtherIsExclusiveAndKeepsNotesAsUserNote() {
        val form = QuestionAnswerForm(
            tool(
                "request_user_input",
                """{"questions":[{"id":"target","question":"Choose","isOther":true,"multiple":true,"options":[{"label":"Alpha"},{"label":"Beta"}]}]}""",
            ),
        )
        var draft = QuestionAnswerDraft().select(0, 0, form).select(1, 0, form)
        assertEquals(setOf(0, 1), draft.selected(0))
        draft = draft.select(2, 0, form)
        assertEquals(setOf(2), draft.selected(0))
        assertTrue(draft.showsText(0, form))
        draft = draft.withText(" note ", 0, form).select(0, 0, form)
        assertEquals(setOf(0), draft.selected(0)) // Picking a real option drops "Other".
        draft = draft.select(2, 0, form)
        assertEquals(
            PermissionAction.NestedAnswers(mapOf("target" to listOf("None of the above", "user_note: note"))),
            draft.submission(form),
        )
    }

    @Test fun requestPrefillShowsTheNoteAndIsSubmitted() {
        val form = QuestionAnswerForm(
            tool(
                "request_user_input",
                """{"questions":[{"id":"target","question":"Where?","prefill":"production","options":[{"label":"staging"}]}]}""",
            ),
        )
        val draft = QuestionAnswerDraft()
        assertTrue(draft.showsText(0, form))
        assertFalse(draft.toggleText(0, form).showsText(0, form))
        assertEquals(
            PermissionAction.NestedAnswers(mapOf("target" to listOf("staging", "user_note: production"))),
            draft.select(0, 0, form).submission(form),
        )
    }

    @Test fun duplicateKeysCollapseAndMalformedAskFallsBackToFreeText() {
        val dup = QuestionAnswerForm(
            tool("request_user_input", """{"questions":[{"id":"a","question":"One"},{"id":"a","question":"Two"}]}"""),
        )
        assertEquals(1, dup.fields.size)

        val malformed = QuestionAnswerForm(tool("AskUserQuestion", """{"questions":"nope"}"""))
        assertEquals(1, malformed.fields.size)
        val draft = QuestionAnswerDraft()
        assertTrue(draft.showsText(0, malformed))
        assertEquals(
            PermissionAction.FlatAnswers(mapOf("0" to listOf("hello"))),
            draft.withText("hello", 0, malformed).submission(malformed),
        )
    }

    @Test fun cursorDialectSubmitsStableIds() {
        val form = QuestionAnswerForm(
            tool(
                "CursorAskQuestion",
                """{"questions":[{"id":"env","prompt":"Where?","options":[{"id":"stg","label":"Staging"}]}]}""",
            ),
        )
        assertEquals(
            PermissionAction.FlatAnswers(mapOf("env" to listOf("stg"))),
            QuestionAnswerDraft().select(0, 0, form).submission(form),
        )
    }

    @Test fun signInRequestsNeedTheConfirmationOption() {
        val url = "https://example.com/login?state=a|b"
        val form = QuestionAnswerForm(
            tool(
                "request_user_input",
                """{"url":"$url","questions":[{"id":"__mcp_url_confirmation","question":"Sign in","options":[{"label":"Continue","description":"$url"}]}]}""",
            ),
        )
        assertEquals(url, form.url)
        assertFalse(form.isUrlConfirmed(QuestionAnswerDraft()))
        assertTrue(form.isUrlConfirmed(QuestionAnswerDraft().select(0, 0, form)))
    }

    @Test fun saverRoundTripsTheDraft() {
        val form = QuestionAnswerForm(twoQuestions)
        val draft = QuestionAnswerDraft().select(1, 0, form).select(0, 1, form).toggleText(1, form).withText("x", 1, form)
        val saved = with(QuestionAnswerDraft.Saver) { androidx.compose.runtime.saveable.SaverScope { true }.save(draft) }!!
        assertEquals(draft, QuestionAnswerDraft.Saver.restore(saved))
    }

    // ---------------------------------------------- native DSH questions --

    /** The pending request's arguments carry the CLI's `hapiDshQuestionVersion: 1` stamp. */
    private val dshTwoQuestions = tool(
        "ask_user_question",
        """{"hapiDshQuestionVersion":1,"questions":[""" +
            """{"question":"First?","options":[{"label":" Blue "},{"label":"Production"}]},""" +
            """{"question":"Second?","multi_select":true,"options":[{"label":" One "},{"label":"Two"}]}]}""",
    )

    @Test fun nativeQuestionsKeepTheirLabelsAsSentAndReadTheSnakeCaseFlag() {
        val form = QuestionAnswerForm(dshTwoQuestions)
        assertTrue(form.dshNative)
        val first = form.fields[0]
        assertEquals(listOf(" Blue ", "Production"), first.options.map { it.label })
        assertFalse(first.multiple)
        assertTrue(form.fields[1].multiple, "multi_select is the DSH native dialect's flag")
        assertEquals(" One ", form.fields[1].options[0].label, "a native label is not trimmed")
        assertFalse(QuestionAnswerForm(twoQuestions).dshNative)
    }

    /** Web `skip`/`submit`: one question may be skipped while the rest are answered, with the answer's exact shape. */
    @Test fun dshNativeSkipsOneQuestionAndEncodesTheCustomAnswerReversibly() {
        val form = QuestionAnswerForm(dshTwoQuestions)
        // Question 0: "Other" chosen with a custom answer named like an option.
        var draft = QuestionAnswerDraft().toggleOther(0, form).withText("Production", 0, form).next(form)
        assertEquals(1, draft.currentPage(form))
        // Question 1 (the last): Skip submits the batch with it empty.
        draft = draft.skipCurrent(form)
        assertEquals(1, draft.currentPage(form), "the last step does not advance")
        assertTrue(draft.isAnswered(1, form), "a skipped step counts as answered")

        val action = draft.submission(form) as PermissionAction.FlatAnswers
        assertEquals(
            linkedMapOf(
                "0" to listOf("Production"),
                "1" to emptyList(),
                "__hapi_dsh_ask_user_v1" to listOf("""{"0":{"selected":[],"custom":"Production"},"1":{"selected":[]}}"""),
            ),
            action.answers,
        )
    }

    /** The flat map carries trimmed labels where the structured batch keeps them as sent (web `computeAnswersForQuestion`). */
    @Test fun dshNativeFlatAnswersTrimPaddedLabelsAndStructuredOnesDoNot() {
        val form = QuestionAnswerForm(dshTwoQuestions)
        val draft = QuestionAnswerDraft().select(0, 0, form) // " Blue " chosen on question 0
            .next(form).select(0, 1, form).select(1, 1, form) // One and Two on question 1
        val action = draft.submission(form) as PermissionAction.FlatAnswers

        assertEquals(listOf("Blue"), action.answers["0"])
        assertEquals(listOf("One", "Two"), action.answers["1"])
        assertEquals(
            listOf("""{"0":{"selected":[" Blue "]},"1":{"selected":[" One ","Two"]}}"""),
            action.answers["__hapi_dsh_ask_user_v1"] ?: error("the structured batch must ride the reserved key"),
        )
    }

    /** Web: answering a skipped question — a choice, "Other", or typing — un-skips it. */
    @Test fun dshNativeAnswersClearTheSkip() {
        val form = QuestionAnswerForm(dshTwoQuestions)
        val skipped = QuestionAnswerDraft().skipCurrent(form).previous(form)
        assertTrue(skipped.isAnswered(0, form))

        val chosen = skipped.select(1, 0, form).next(form).skipCurrent(form)
        assertEquals(
            PermissionAction.FlatAnswers(
                linkedMapOf(
                    "0" to listOf("Production"),
                    "1" to emptyList(),
                    "__hapi_dsh_ask_user_v1" to listOf("""{"0":{"selected":["Production"]},"1":{"selected":[]}}"""),
                ),
            ),
            chosen.submission(form),
        )

        val typed = skipped.toggleOther(0, form).withText("typed", 0, form).next(form).skipCurrent(form)
        assertEquals(
            listOf("""{"0":{"selected":[],"custom":"typed"},"1":{"selected":[]}}"""),
            (typed.submission(form) as PermissionAction.FlatAnswers).answers["__hapi_dsh_ask_user_v1"],
        )
    }

    /** A non-native card never grows the marker, and skipCurrent stays a no-op there. */
    @Test fun plainCardsSubmitWithoutTheMarker() {
        val form = QuestionAnswerForm(twoQuestions)
        val action = QuestionAnswerDraft().select(0, 0, form).next(form).select(0, 1, form).submission(form)
        assertEquals(PermissionAction.FlatAnswers(mapOf("0" to listOf("staging"), "1" to listOf("lint"))), action)
        assertEquals(QuestionAnswerDraft(), QuestionAnswerDraft().skipCurrent(form), "skipCurrent is a no-op without the marker")
    }

    @Test fun theSaverCarriesTheSkips() {
        val form = QuestionAnswerForm(dshTwoQuestions)
        val draft = QuestionAnswerDraft().skipCurrent(form).withText("kept", 1, form)
        val saved = with(QuestionAnswerDraft.Saver) { androidx.compose.runtime.saveable.SaverScope { true }.save(draft) }!!
        assertEquals(draft, QuestionAnswerDraft.Saver.restore(saved))
    }

    @Test fun cardStateFollowsPermissionAndAnswers() {
        val pending = twoQuestions
        val details = questionToolDetails(pending)
        assertEquals(QuestionCardState.Answering, QuestionCardState.of(pending, details, null))
        assertEquals(QuestionCardState.Submitting, QuestionCardState.of(pending, details, PermissionRowOverride.Resolving()))
        assertEquals(QuestionCardState.Handled, QuestionCardState.of(pending, details, PermissionRowOverride.AlreadyHandled))
        val denied = pending.copy(permission = pending.permission!!.copy(status = "denied"))
        assertEquals(QuestionCardState.Canceled, QuestionCardState.of(denied, questionToolDetails(denied), null))
        val answered = pending.copy(
            permission = pending.permission!!.copy(status = "approved", answers = HapiJson.parseToJsonElement("""{"0":["prod"]}""")),
        )
        assertEquals(QuestionCardState.Answered, QuestionCardState.of(answered, questionToolDetails(answered), null))
        assertEquals(QuestionCardState.Failed, QuestionCardState.of(pending.copy(state = "error"), details, null))
    }

    @Test fun answerSummaryJoinsChoicesAndCollapsesWhitespace() {
        val answered = twoQuestions.copy(
            permission = twoQuestions.permission!!.copy(
                status = "approved",
                answers = HapiJson.parseToJsonElement("""{"0":["prod"],"1":["lint","multi\nline  custom"]}"""),
            ),
        )
        val questions = questionToolDetails(answered).questions
        assertEquals("prod", questionAnswerSummary(questions[0], "Other", "(empty)"))
        assertEquals("lint · multi line custom", questionAnswerSummary(questions[1], "Other", "(empty)"))
    }
}
