import { createHash } from 'node:crypto'
import { isAlias, parse as parseYaml, parseDocument } from 'yaml'
import type { IssueFormCheckboxOption, IssueFormField, IssueTemplate } from '@hapi/protocol'

/** Hash of a template's raw file content — see IssueTemplateBase.revision. */
function hashTemplateRevision(raw: string): string {
    return createHash('sha256').update(raw).digest('hex')
}

const SUPPORTED_FIELD_TYPES = new Set(['markdown', 'input', 'textarea', 'dropdown', 'checkboxes'])

// GitHub forbids certain words in the `label` of input/textarea elements
// "commonly used by attackers," to limit credentials/PII posted publicly
// in an issue (confirmed against GitHub's own validation-errors doc,
// "Body[i]: label contains forbidden word") — it discloses exactly one
// example, "password," and explicitly states its examples aren't an
// exhaustive list, with no published full list anywhere (deliberately,
// since publishing an anti-abuse filter in full would let it be trivially
// worked around). Checking the one disclosed word is a strict coverage
// improvement with no false rejections.
//
// Previously left unimplemented on the theory that a miss here fails
// visibly, not silently: `gh issue create --title --body` was assumed to
// get re-validated against the originating form schema the same way
// GitHub's own form UI would reject it. It doesn't — GitHub's REST
// issue-create call has no concept of the originating .yml template at
// all, so a forbidden-word label that slips past this check is never
// validated by anyone; the issue gets created exactly as filled in (bot
// review, tiann/hapi#2147, follow-up). Checked against `kind: 'unsupported'`
// the same way every other GitHub-documented template-validity rule in
// this file is — a repo whose only local template has this flaw must NOT
// count as having valid local coverage, same as a duplicate id or a
// reserved dropdown word wouldn't.
const FORBIDDEN_LABEL_WORDS = ['password']

function containsForbiddenLabelWord(label: string): boolean {
    const lower = label.toLowerCase()
    return FORBIDDEN_LABEL_WORDS.some(word => lower.includes(word))
}

// This codebase's own `yaml` dependency only coerces literal `true`/`false`
// to a non-string — GitHub's own backend parser (the authority
// `githubValid` answers to) additionally coerces bare `yes`/`no`/`on`/`off`
// (any case) the same way, confirmed directly against GitHub's docs. A
// scalar written unquoted as one of these words is a Boolean to GitHub but
// a plain string here, so checking only the already-resolved JS value can
// never tell that apart from a legitimately quoted `"Yes"` — both arrive as
// the identical string. Shared between the dropdown-options check and the
// field-label check below (bot review, tiann/hapi#2147, follow-up: the
// label check was the one instance of this exact mechanism not yet applied
// to every scalar GitHub requires to be a string).
const GITHUB_BOOLEAN_WORDS = new Set(['y', 'yes', 'n', 'no', 'true', 'false', 'on', 'off'])

// A YAML ALIAS (`*ref`) has no `.type`/`.items` of its own at all —
// resolving it (bot review, tiann/hapi#2147, follow-up, confirmed
// directly against the `yaml` library) returns the REAL node its
// anchor points to, preserving that node's own shape: an alias to a
// QUOTED anchor correctly resolves to a QUOTE_DOUBLE/QUOTE_SINGLE
// node, not a false "unquoted" verdict, and an alias to an entire
// SEQUENCE (not just a scalar) resolves to that sequence's own
// `.items`, not nothing. This is the precise fix — treating "no
// .type/.items at all" as unconditionally at-risk (an earlier,
// cruder version of this check) would over-reject a safe
// quoted-anchor alias and under-handle an aliased whole array the
// same wrong way all over again, just for a different shape.
function resolveAliasNode(cstDoc: ReturnType<typeof parseDocument>, node: unknown): { type?: string; items?: unknown[] } | undefined {
    return isAlias(node) ? (node.resolve(cstDoc) as { type?: string; items?: unknown[] } | undefined) : (node as { type?: string; items?: unknown[] } | undefined)
}

// Whether a scalar is NOT explicitly quoted by the template's author —
// the actual condition GitHub's own parser cares about, not merely
// "is this node's own type literally PLAIN." Resolves an alias first
// (see resolveAliasNode above) so an alias to an unquoted plain scalar
// is correctly treated the same as writing that scalar directly — a
// standards-compliant YAML parser (the authority `githubValid`
// answers to) resolves the alias before applying its Boolean-coercion
// rule, the same as if it had been written there directly. Excludes
// BLOCK_LITERAL/BLOCK_FOLDED (`|`/`>`) — standard YAML never
// Boolean-coerces a block scalar regardless of content.
function isUnquotedScalarNode(cstDoc: ReturnType<typeof parseDocument>, node: unknown): boolean {
    const resolved = resolveAliasNode(cstDoc, node)
    return resolved?.type !== 'QUOTE_SINGLE' && resolved?.type !== 'QUOTE_DOUBLE'
        && resolved?.type !== 'BLOCK_LITERAL' && resolved?.type !== 'BLOCK_FOLDED'
}

// GitHub's own "Forbidden keys" rule (confirmed directly against
// GitHub's validation-errors page; bot review, tiann/hapi#2147,
// follow-up) is independent of context — it's not "forbidden as a
// validations key for type X," it's "forbidden as a key anywhere in
// the document," because YAML would otherwise parse the key itself
// as a Boolean. Every semantic key name this parser already allows
// (name/description/body/type/id/attributes/validations/label/
// placeholder/value/render/multiple/options/default/required/
// min_length/accept) happens not to collide with one of these words,
// so the EXISTING allow-lists already reject a forbidden-word key
// used in any of their contexts — just under the wrong error message
// ("unexpected key" rather than "forbidden key"), with the same
// correct kind/githubValid outcome either way. The one place that
// check doesn't reach at all: a `markdown` element's own
// `validations:` block, which has no entry in
// `PERMITTED_VALIDATIONS_KEYS` (markdown has no documented
// "Validations for markdown" section) and so was never checked for
// ANYTHING, forbidden word or not. This exact (case-sensitive) list
// is GitHub's own — not every possible casing of each word, only the
// specific patterns YAML 1.1 itself coerces to Boolean.
const GITHUB_FORBIDDEN_KEYS = new Set([
    'y', 'Y', 'yes', 'Yes', 'YES', 'n', 'N', 'no', 'No', 'NO',
    'true', 'True', 'TRUE', 'false', 'False', 'FALSE',
    'on', 'On', 'ON', 'off', 'Off', 'OFF'
])

// `label`/`description`/`placeholder`/`value`/`render` are all documented
// as String on GitHub's own per-type attribute tables (confirmed directly
// against "Syntax for GitHub's form schema" — a different, more specific
// page than "Syntax for issue forms"; bot review, tiann/hapi#2147,
// follow-up cited it first). Each is subject to the identical three gaps
// already fixed one key at a time elsewhere in this file: wrong type
// (`placeholder: true`), blank-when-present ("Empty strings... are also
// not permissible when the field expects a string"), and an unquoted
// GitHub-boolean word this codebase's own yaml library leaves as a
// string (`description: Yes`, the review's own example) but GitHub's
// backend coerces. One shared check closes all three for every
// attribute that needs it, rather than one more key per round.
//
// `containerKey` defaults to `attributes` for every existing caller;
// `validations.accept` (upload-specific, bot review, tiann/hapi#2147,
// follow-up) is also GitHub-documented String and needs the identical
// three checks, just against the sibling `validations:` map instead of
// `attributes:`.
function invalidAttributeStringReason(
    cstDoc: ReturnType<typeof parseDocument>,
    elementIndex: number,
    attrKey: string,
    value: unknown,
    containerKey: 'attributes' | 'validations' = 'attributes'
): string | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'string') return `"${attrKey}" must be a string`
    if (value.trim().length === 0) return `"${attrKey}" must be a non-blank string`
    const node = cstDoc.getIn(['body', elementIndex, containerKey, attrKey], true)
    if (isUnquotedScalarNode(cstDoc, node) && GITHUB_BOOLEAN_WORDS.has(value.toLowerCase())) {
        return `"${attrKey}" is an unquoted word GitHub's own parser would read as a Boolean — wrap it in quotes`
    }
    return undefined
}

// Same mechanism as `invalidAttributeStringReason` above, for a
// top-level scalar (`name`/`description`/`title`) instead of a field's
// nested `attributes`/`validations` value — these live directly at the
// document root, so the CST path has no `body[i]` prefix (bot review,
// tiann/hapi#2147, follow-up: flagged `description` specifically, but
// GitHub's top-level syntax table types `name` and `title` as String
// too, the identical gap).
function invalidTopLevelStringReason(
    cstDoc: ReturnType<typeof parseDocument>,
    key: string,
    value: unknown
): string | undefined {
    if (value === undefined) return undefined
    if (typeof value !== 'string') return `"${key}" must be a string`
    if (value.trim().length === 0) return `"${key}" must be a non-blank string`
    const node = cstDoc.getIn([key], true)
    if (isUnquotedScalarNode(cstDoc, node) && GITHUB_BOOLEAN_WORDS.has(value.toLowerCase())) {
        return `"${key}" is an unquoted word GitHub's own parser would read as a Boolean — wrap it in quotes`
    }
    return undefined
}

// GitHub documents `validations.required` (every type) and dropdown's
// `attributes.multiple` as Boolean (bot review, tiann/hapi#2147,
// follow-up — `multiple` found alongside `required`, identical shape) —
// the INVERSE of every String check above: an unquoted Boolean-word
// (`required: yes`) IS valid here, since GitHub's own backend coerces
// it to Boolean the same way this codebase's extended word list does,
// but a QUOTED one (`required: "yes"`) is a String to GitHub, failing
// the Boolean requirement, and anything else (a number, an array, an
// unrecognized word) fails outright. The existing `=== true` reads
// elsewhere in this file silently treat every one of those invalid
// cases as simply "false" rather than rejecting the template — this
// only adds the missing rejection; it deliberately leaves those
// existing reads' own handling of a VALID unquoted Boolean-word
// (`required: yes` still computing `false` rather than `true`) alone,
// a separate, non-githubValid-affecting rendering-fidelity gap, not
// addressed here.
function invalidBooleanReason(
    cstDoc: ReturnType<typeof parseDocument>,
    path: readonly (string | number)[],
    key: string,
    value: unknown
): string | undefined {
    if (value === undefined || typeof value === 'boolean') return undefined
    if (typeof value === 'string') {
        const node = cstDoc.getIn(path, true)
        if (isUnquotedScalarNode(cstDoc, node) && GITHUB_BOOLEAN_WORDS.has(value.toLowerCase())) {
            return undefined
        }
    }
    return `"${key}" must be a Boolean`
}

// GitHub's own attribute tables, one per field type (confirmed directly
// against GitHub's documented form-schema syntax) — the full permitted
// set, used to reject an unrecognized attribute key (see the main parse
// loop's own comment for why this needed checking at all).
const PERMITTED_FIELD_ATTRIBUTES: Record<string, Set<string>> = {
    markdown: new Set(['value']),
    input: new Set(['label', 'description', 'placeholder', 'value']),
    textarea: new Set(['label', 'description', 'placeholder', 'value', 'render']),
    dropdown: new Set(['label', 'description', 'multiple', 'options', 'default']),
    checkboxes: new Set(['label', 'description', 'options']),
    upload: new Set(['label', 'description'])
}

// GitHub's own per-type "Validations for X" tables, the sibling of the
// attribute allow-list above for the `validations:` map instead of
// `attributes:` (bot review, tiann/hapi#2147, follow-up) — unlike
// `attributes`/top-level/body-element keys, which already reject an
// unrecognized key via their own allow-lists elsewhere in this file,
// `validations` had no such check: the parser just reads
// `validations.required`/`.min_length`/`.accept` directly and silently
// ignores anything else present, including one of GitHub's own
// documented "Forbidden keys" (`y`/`yes`/`on`/`off`/etc, in any case,
// confirmed directly against GitHub's validation-errors page) — a form
// with, say, `validations: { off: true }` still classified as a usable,
// githubValid form here despite using a key GitHub's own chooser would
// reject outright.
const PERMITTED_VALIDATIONS_KEYS: Record<string, Set<string>> = {
    input: new Set(['required', 'min_length']),
    textarea: new Set(['required', 'min_length']),
    dropdown: new Set(['required']),
    checkboxes: new Set(['required']),
    upload: new Set(['required', 'accept'])
}

// The keys a body element itself may carry, sibling to the attribute
// check above but one level shallower (confirmed directly against
// GitHub's validation-errors page) — exactly the set this parser already
// reads off `elObj` elsewhere in this file.
const PERMITTED_BODY_ELEMENT_KEYS = new Set(['type', 'id', 'attributes', 'validations'])

function asString(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined
}

// GitHub's own docs state this explicitly, for both a top-level key and a
// field's own `label` (bot review, tiann/hapi#2147, follow-up, confirmed
// directly against GitHub's validation-errors page): "Empty strings, or
// strings consisting of only whitespaces, are also not permissible when
// the field expects a string." A bare `!asString(...)` check only ever
// caught the non-string case (a Boolean-coerced value) and an EMPTY
// string — a whitespace-only one (`description: "   "`) is truthy in JS
// and silently passed every required-string check in this file.
function asNonBlankString(value: unknown): string | undefined {
    const str = asString(value)
    return str && str.trim().length > 0 ? str : undefined
}

function asStringArray(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function asNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

// GitHub's issue-forms schema makes a field's own `id` optional (it exists
// only so GitHub can pre-fill the field from a URL query param) — `id` never
// reaches the rendered issue body (formatIssueBody keys sections by `label`,
// not `id`), so a field without one is still fully usable here, just needs a
// stable *internal* key for the answers map. Generated from the label
// (GitHub's own fallback source), slugified (review finding: rejecting the
// whole template over a missing id makes an otherwise-valid, GitHub-accepted
// form unusable in Boards).
//
// Transliterates Latin diacritics before stripping non-ASCII characters
// (Meta review follow-up, tiann/hapi#2147) — GitHub's own documented
// mechanism for this is Rails' `parameterize`, which transliterates first
// ("Jürgen" -> "Jurgen") rather than just deleting non-ASCII characters
// outright.
//
// Rewritten to a flat lookup against Rails' own table rather than
// Unicode-NFD-decompose-and-strip (bot review, tiann/hapi#2147,
// follow-up): confirmed directly against the i18n gem's actual
// `HashTransliterator#transliterate` method body —
// `string.gsub(/[^\x00-\x7f]/u) { |char| approximations[char] ||
// replacement }` — Rails does ZERO Unicode decomposition. It is a
// flat, single-codepoint lookup against exactly its own
// `DEFAULT_APPROXIMATIONS` table (fetched and parsed programmatically
// from the live source, not transcribed by hand, to rule out
// transcription error on a ~195-entry table); anything NOT in that
// table becomes Rails' own "?" replacement character, which
// `slugify`'s cleanup below treats as a separator exactly like any
// other non-alphanumeric character — so leaving an unmapped non-ASCII
// character AS-IS here (rather than literally substituting "?" first)
// produces the identical end result once `slugify` runs.
//
// The PREVIOUS NFD-decompose-and-strip approach happened to agree with
// Rails for every character Rails' table ALSO maps with a simple
// single-combining-mark decomposition (é, ñ, ü, and the ~150 other
// common Western/Central-European letters) — which is why it passed
// review for that long — but silently diverged for anything Rails'
// table doesn't cover AND that still has SOME Unicode decomposition,
// which NFD would "helpfully" resolve to a real base letter where
// Rails produces "?" instead. The bot's own repro: a Vietnamese label
// "Cập nhật" (ậ = a + combining-circumflex + combining-dot-below, all
// three codepoints, none of them individually in Rails' table) — NFD
// decompose+strip produced "cap-nhat" (a real base-letter guess), but
// Rails' actual flat lookup produces "c-p-nh-t" (ậ has no table entry,
// becomes "?", collapsed to a separator by parameterize's own
// cleanup) — a genuine GitHub-side id collision with an unrelated
// explicit id "c-p-nh-t" that this parser's prior NFD-based guess
// masked entirely.
const RAILS_TRANSLITERATION_MAP: Record<string, string> = {
    'À': 'A', 'Á': 'A', 'Â': 'A', 'Ã': 'A', 'Ä': 'A', 'Å': 'A',
    'Æ': 'AE', 'Ç': 'C', 'È': 'E', 'É': 'E', 'Ê': 'E', 'Ë': 'E',
    'Ì': 'I', 'Í': 'I', 'Î': 'I', 'Ï': 'I', 'Ð': 'D', 'Ñ': 'N',
    'Ò': 'O', 'Ó': 'O', 'Ô': 'O', 'Õ': 'O', 'Ö': 'O', '×': 'x',
    'Ø': 'O', 'Ù': 'U', 'Ú': 'U', 'Û': 'U', 'Ü': 'U', 'Ý': 'Y',
    'Þ': 'Th', 'ß': 'ss', 'ẞ': 'SS', 'à': 'a', 'á': 'a', 'â': 'a',
    'ã': 'a', 'ä': 'a', 'å': 'a', 'æ': 'ae', 'ç': 'c', 'è': 'e',
    'é': 'e', 'ê': 'e', 'ë': 'e', 'ì': 'i', 'í': 'i', 'î': 'i',
    'ï': 'i', 'ð': 'd', 'ñ': 'n', 'ò': 'o', 'ó': 'o', 'ô': 'o',
    'õ': 'o', 'ö': 'o', 'ø': 'o', 'ù': 'u', 'ú': 'u', 'û': 'u',
    'ü': 'u', 'ý': 'y', 'þ': 'th', 'ÿ': 'y', 'Ā': 'A', 'ā': 'a',
    'Ă': 'A', 'ă': 'a', 'Ą': 'A', 'ą': 'a', 'Ć': 'C', 'ć': 'c',
    'Ĉ': 'C', 'ĉ': 'c', 'Ċ': 'C', 'ċ': 'c', 'Č': 'C', 'č': 'c',
    'Ď': 'D', 'ď': 'd', 'Đ': 'D', 'đ': 'd', 'Ē': 'E', 'ē': 'e',
    'Ĕ': 'E', 'ĕ': 'e', 'Ė': 'E', 'ė': 'e', 'Ę': 'E', 'ę': 'e',
    'Ě': 'E', 'ě': 'e', 'Ĝ': 'G', 'ĝ': 'g', 'Ğ': 'G', 'ğ': 'g',
    'Ġ': 'G', 'ġ': 'g', 'Ģ': 'G', 'ģ': 'g', 'Ĥ': 'H', 'ĥ': 'h',
    'Ħ': 'H', 'ħ': 'h', 'Ĩ': 'I', 'ĩ': 'i', 'Ī': 'I', 'ī': 'i',
    'Ĭ': 'I', 'ĭ': 'i', 'Į': 'I', 'į': 'i', 'İ': 'I', 'ı': 'i',
    'Ĳ': 'IJ', 'ĳ': 'ij', 'Ĵ': 'J', 'ĵ': 'j', 'Ķ': 'K', 'ķ': 'k',
    'ĸ': 'k', 'Ĺ': 'L', 'ĺ': 'l', 'Ļ': 'L', 'ļ': 'l', 'Ľ': 'L',
    'ľ': 'l', 'Ŀ': 'L', 'ŀ': 'l', 'Ł': 'L', 'ł': 'l', 'Ń': 'N',
    'ń': 'n', 'Ņ': 'N', 'ņ': 'n', 'Ň': 'N', 'ň': 'n', 'ŉ': '\'n',
    'Ŋ': 'NG', 'ŋ': 'ng', 'Ō': 'O', 'ō': 'o', 'Ŏ': 'O', 'ŏ': 'o',
    'Ő': 'O', 'ő': 'o', 'Œ': 'OE', 'œ': 'oe', 'Ŕ': 'R', 'ŕ': 'r',
    'Ŗ': 'R', 'ŗ': 'r', 'Ř': 'R', 'ř': 'r', 'Ś': 'S', 'ś': 's',
    'Ŝ': 'S', 'ŝ': 's', 'Ş': 'S', 'ş': 's', 'Š': 'S', 'š': 's',
    'Ţ': 'T', 'ţ': 't', 'Ť': 'T', 'ť': 't', 'Ŧ': 'T', 'ŧ': 't',
    'Ũ': 'U', 'ũ': 'u', 'Ū': 'U', 'ū': 'u', 'Ŭ': 'U', 'ŭ': 'u',
    'Ů': 'U', 'ů': 'u', 'Ű': 'U', 'ű': 'u', 'Ų': 'U', 'ų': 'u',
    'Ŵ': 'W', 'ŵ': 'w', 'Ŷ': 'Y', 'ŷ': 'y', 'Ÿ': 'Y', 'Ź': 'Z',
    'ź': 'z', 'Ż': 'Z', 'ż': 'z', 'Ž': 'Z', 'ž': 'z', 'Ǫ': 'O',
    'ǫ': 'o', 'Ǭ': 'O', 'ǭ': 'o',
}

// ActiveSupport's own `transliterate` (the actual public entry point
// GitHub's backend calls — the i18n gem's `HashTransliterator` this
// file otherwise mirrors is only the piece it delegates to) normalizes
// to Unicode NFC BEFORE the flat lookup (bot review, tiann/hapi#2147,
// follow-up, confirmed directly against Rails' own source:
// `ActiveSupport::Multibyte::Unicode.tidy_bytes(string).unicode_normalize(:nfc)`,
// then THAT result is handed to `I18n.transliterate`). Composing first
// matters because Unicode allows the identical visible text to be
// encoded either way: "è" as the single precomposed codepoint (which
// IS in `RAILS_TRANSLITERATION_MAP`) or as "e" + a standalone combining
// grave accent (which is NOT — combining marks aren't individually
// listed in Rails' table, only precomposed letters are). Without this
// step, a label some editor or copy-paste happened to produce in
// decomposed form fell through this file's lookup with the combining
// mark unmapped (collapsing to a separator via `slugify`'s cleanup,
// same as any other unmapped character), producing a DIFFERENT
// generated id than the identical-looking, precomposed spelling of the
// same label would — a real id collision GitHub's own `parameterize`
// catches (both spellings resolve to the same result once Rails
// composes first) that this parser missed.
function transliterate(label: string): string {
    return label.normalize('NFC').replace(/[^\x00-\x7f]/g, char => RAILS_TRANSLITERATION_MAP[char] ?? char)
}

// GitHub's docs quote Rails' `parameterize` as preserving dashes AND
// underscores "unless they are used as separators" (bot review follow-up)
// — e.g. "Jolie__" stays "jolie__", not "jolie--" or "jolie". The previous
// version replaced ANY non-alphanumeric run with a dash, which silently
// turned every underscore into a dash too — so "Name_US" and "Name-US"
// collided here ("name-us" both) even though real `parameterize` keeps
// them distinct ("name_us" vs "name-us"), the same "we reject on a
// collision GitHub wouldn't actually see" risk the diacritic fix above
// exists to close. Underscores (and the separator dash itself) are now
// excluded from the "strip this" character class; only RUNS of the
// actual separator character get collapsed/trimmed at the edges, same as
// Rails only collapses/strips the separator, never an unrelated character
// that happens to look like one.
//
// Full divergence surface against `parameterize`'s own five steps (Meta
// review, follow-up, enumerated and verified against this exact
// implementation rather than left as "nothing else has surfaced yet"):
// (1) transliterate — `transliterate()` above; (2) replace runs outside
// `[a-z0-9_-]` with the separator, (3) collapse runs of the separator,
// (4) strip it from the ends, (5) downcase — steps (2)-(5) below. Steps
// 3-5 were already correct before this round; only 1 and 2 needed fixing.
function slugify(label: string): string {
    const slug = transliterate(label).toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/-{2,}/g, '-')
        .replace(/^-+|-+$/g, '')
    return slug || 'field'
}

// GitHub documents this exact collision as its own validation error,
// "Labels are too similar" (bot review follow-up), confirmed directly
// against https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/common-validation-errors-when-creating-issue-forms#labels-are-too-similar
// — if an idless field's label parameterizes to a reference another field
// already claims — another idless field's label, OR another field's
// *explicit* id — GitHub rejects the form outright. GitHub's own
// documented example pairs an idless "Name?" against an explicit `id:
// name` field with label "Name???????" and rejects it, even though the
// labels are literally different text. A numeric suffix used to paper
// over this (silently handing out `name-us-2`) instead of rejecting,
// which is the same "malformed template silently tolerated, wrongly
// counted as local .github coverage" class as every other
// duplicate-identifier check in this file. No suffix retry: a collision
// is a rejection, not something to resolve.
function generateFieldId(label: string, usedIds: Set<string>): string | undefined {
    const candidate = slugify(label)
    if (usedIds.has(candidate)) return undefined
    usedIds.add(candidate)
    return candidate
}

/**
 * Parses one `.github/ISSUE_TEMPLATE/*.yml` issue form into a normalized
 * `IssueTemplate`, or an `unsupported` marker when the form uses a
 * body-element `type` outside `markdown`/`input`/`textarea`/`dropdown`/
 * `checkboxes` (operator decision, hapi#238: the whole template is excluded
 * rather than rendered with that one field silently dropped — "partial
 * support that fails loudly beats full support that silently drops a
 * field").
 */
export function parseIssueFormYaml(id: string, raw: string): IssueTemplate {
    // Parsed via the CST-preserving `parseDocument` (not the plain `parse`)
    // so dropdown options can be checked for literal quoting below — see
    // the dropdown branch's own comment for why that distinction matters.
    // `parseDocument` never throws; malformed YAML surfaces in `.errors`
    // instead, with `.toJS()` still producing a best-effort (and here,
    // unusable) result alongside it. `.toJS()` itself CAN still throw
    // (bot review, tiann/hapi#2147, follow-up, confirmed directly: an
    // anchor/alias expansion deep enough to look like a resource-
    // exhaustion attack throws "Excessive alias count..." from `.toJS()`
    // even though `.errors` is empty at that point) — the plain `parse()`
    // this replaced wrapped exactly this in one call, so the try/catch
    // around it already covered this failure mode; splitting the parse
    // from the convert step dropped that coverage for the convert half.
    // One malformed template throwing uncaught here would crash whatever
    // caller is listing ALL of a repo's templates, not just mark this one
    // unsupported.
    let cstDoc: ReturnType<typeof parseDocument>
    let doc: unknown
    try {
        cstDoc = parseDocument(raw)
        if (cstDoc.errors.length > 0) {
            return { id, name: id, kind: 'unsupported', reason: 'Could not parse this template\'s YAML', githubValid: false }
        }
        doc = cstDoc.toJS()
    } catch {
        return { id, name: id, kind: 'unsupported', reason: 'Could not parse this template\'s YAML', githubValid: false }
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        return { id, name: id, kind: 'unsupported', reason: 'Template is not a valid issue form', githubValid: false }
    }
    const obj = doc as Record<string, unknown>
    // GitHub's own top-level syntax table documents exactly these eight
    // keys (bot review, tiann/hapi#2147, follow-up, confirmed directly
    // against GitHub's docs) and rejects any other top-level key outright
    // ("`input` is not a permitted key") — nothing here ever checked for
    // one. This is the SAME mechanism, not a separate check, as GitHub's
    // documented "Forbidden keys" list (y/yes/true/off/...): those exist
    // because an unquoted boolean-like key could otherwise slip past a
    // permitted-key check that only looked at known boolean-ish names —
    // here, any key outside this exact set is rejected regardless of
    // what it looks like, so a form using one of those names as a key
    // gets caught the same way a typo'd key would, with no separate list
    // to maintain.
    const PERMITTED_TOP_LEVEL_KEYS = new Set(['name', 'description', 'body', 'assignees', 'labels', 'title', 'type', 'projects'])
    for (const key of Object.keys(obj)) {
        if (!PERMITTED_TOP_LEVEL_KEYS.has(key)) {
            return { id, name: id, kind: 'unsupported', reason: `Template has an unexpected top-level key "${key}"`, githubValid: false }
        }
    }
    // GitHub requires `name` on an issue form — the legacy .md path
    // already enforces this via hasRequiredLegacyTemplateFrontmatter, but
    // this .yml path fell back to the filename instead of rejecting it,
    // so a file missing it was accepted as a usable form and counted
    // toward local .github-inheritance coverage even though GitHub's own
    // chooser would never have offered it (review finding, tiann/hapi#2147).
    const name = asNonBlankString(obj.name)
    if (!name) {
        return { id, name: id, kind: 'unsupported', reason: 'Template is missing the required "name" field', githubValid: false }
    }
    // `name` is required String per GitHub's own top-level syntax table —
    // the missing/blank cases are already covered above via
    // `asNonBlankString`; this adds the one remaining gap, an unquoted
    // Boolean-word value (`name: Yes`) GitHub's own backend coerces to
    // Boolean where String is required (bot review, tiann/hapi#2147,
    // follow-up: flagged `description`'s matching gap, `name` has the
    // identical one).
    const nameReason = invalidTopLevelStringReason(cstDoc, 'name', obj.name)
    if (nameReason) {
        return { id, name, kind: 'unsupported', reason: `Template's ${nameReason}`, githubValid: false }
    }
    // Not documented on GitHub's own syntax/validation-errors pages (both
    // checked directly — neither mentions a length minimum), but confirmed
    // real via multiple independent real-world repos hitting GitHub's own
    // in-editor error "Name is too short (minimum is 3 characters)" (bot
    // review, tiann/hapi#2147, follow-up) — a template named "Bug" (3
    // characters) meets that minimum and would be offered by GitHub's own
    // chooser; the review's own example used it as a rejection case, which
    // the literal GitHub error string contradicts. Threshold here matches
    // the quoted error exactly: fewer than 3 is rejected, 3 or more passes.
    if (name.length < 3) {
        return { id, name, kind: 'unsupported', reason: `Template name "${name}" is too short (GitHub requires at least 3 characters)`, githubValid: false }
    }
    // `description` is required alongside `name` per GitHub's own top-level
    // syntax table (review finding, tiann/hapi#2147, follow-up on the name
    // check above) — a form missing it isn't one GitHub's own template
    // editor would even save, let alone offer in the chooser.
    if (!asNonBlankString(obj.description)) {
        return { id, name, kind: 'unsupported', reason: 'Template is missing the required "description" field', githubValid: false }
    }
    // Same remaining gap as `name` above, for `description` (bot review,
    // tiann/hapi#2147, follow-up: an unquoted top-level `description: Yes`
    // still parsed as usable text here, while GitHub's own backend reads
    // it as a Boolean, failing GitHub's "description must be a string"
    // requirement).
    const descriptionReason = invalidTopLevelStringReason(cstDoc, 'description', obj.description)
    if (descriptionReason) {
        return { id, name, kind: 'unsupported', reason: `Template's ${descriptionReason}`, githubValid: false }
    }
    // `title` is optional, but GitHub's top-level syntax table still types
    // it as String, with the identical three checks (wrong type, blank,
    // unquoted Boolean word) as `name`/`description` above —
    // `invalidTopLevelStringReason` already skips undefined, so it
    // doubles as the "absent is fine" case `asNonBlankString` can't
    // express for an optional key.
    const titleReason = invalidTopLevelStringReason(cstDoc, 'title', obj.title)
    if (titleReason) {
        return { id, name, kind: 'unsupported', reason: `Template's ${titleReason}`, githubValid: false }
    }
    // `labels`/`assignees`/`projects` all accept an Array OR a
    // comma-delimited string — a whitespace-only STRING form is GitHub's
    // own cited example of "Empty strings, or strings consisting of only
    // whitespaces, are also not permissible when the field expects a
    // string" (confirmed directly against GitHub's docs, which use
    // `assignees: "      "` verbatim as the example; bot review,
    // tiann/hapi#2147, follow-up). `asStringListField` alone would
    // silently split/trim/filter that down to an empty array — "no
    // assignees declared" — rather than rejecting the template, same
    // silent-acceptance gap as every other check in this family. An
    // empty ARRAY (`assignees: []`) is unaffected; GitHub's example is
    // specific to the blank-string form. `projects` joined this loop a
    // round later (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // top-level syntax table documents the identical type for it, and a
    // literal `projects: true` had the same "silently falls through to
    // an empty array" gap `asStringArray` alone has below, just one key
    // later than `labels`/`assignees` got it.
    for (const [key, value] of [['labels', obj.labels], ['assignees', obj.assignees], ['projects', obj.projects]] as const) {
        if (value === undefined || Array.isArray(value)) continue
        // Anything present-and-not-an-Array must be the other documented
        // alternative, a String — GitHub's "Array or comma-delimited
        // string" type (bot review, tiann/hapi#2147, follow-up). A
        // literal Boolean/number here used to silently fall through
        // `asStringListField`'s own `typeof value === 'string'` branch
        // into `asStringArray`, which returns `[]` for a non-array,
        // non-string value — "no labels declared" rather than rejecting
        // a template GitHub's own chooser would never have offered.
        if (typeof value !== 'string') {
            return { id, name, kind: 'unsupported', reason: `Template's "${key}" must be an Array or a comma-delimited string`, githubValid: false }
        }
        if (value.trim().length === 0) {
            return { id, name, kind: 'unsupported', reason: `Template's "${key}" is a whitespace-only string`, githubValid: false }
        }
        // Same mechanism as every other top-level String check above: an
        // unquoted `labels: Yes` parses as the one-item comma-delimited
        // string "Yes" here, but GitHub's own backend reads it as a
        // Boolean, which satisfies neither of the two valid types.
        const node = cstDoc.getIn([key], true)
        if (isUnquotedScalarNode(cstDoc, node) && GITHUB_BOOLEAN_WORDS.has(value.toLowerCase())) {
            return { id, name, kind: 'unsupported', reason: `Template's "${key}" is an unquoted word GitHub's own parser would read as a Boolean — wrap it in quotes`, githubValid: false }
        }
    }
    const bodyRaw = obj.body
    if (!Array.isArray(bodyRaw) || bodyRaw.length === 0) {
        return { id, name, kind: 'unsupported', reason: 'Template has no body elements', githubValid: false }
    }
    // GitHub explicitly documents this as a validation error ("Body must
    // contain at least one non-markdown field") — markdown elements are
    // static text, never submitted, so a body made of only markdown
    // collects no input at all (review finding, tiann/hapi#2147, follow-up).
    if (bodyRaw.every(element => (element as Record<string, unknown> | null)?.type === 'markdown')) {
        return { id, name, kind: 'unsupported', reason: 'Template body must contain at least one non-markdown field', githubValid: false }
    }

    // GitHub issue forms can also declare a top-level `type:` (issue type)
    // or `projects:` (project board auto-assignment) — neither survives
    // Boards' own create path (hub only ever submits title/body/labels/
    // assignees), so silently proceeding would create an issue missing
    // metadata the template author expected every submission to carry.
    // Same "fail loudly" principle as an unsupported body-element type
    // above: the whole template is excluded rather than rendered with
    // one of its declared properties silently dropped (review finding).
    //
    // Recorded rather than returned immediately (bot review,
    // tiann/hapi#2147, follow-up) — the rest of the body still needs full
    // validation below. An early return here (or on a field-level `upload`
    // type further down) skipped validating whatever came after it, so a
    // template with, say, a `projects:` key followed by a genuinely
    // malformed field used to come back `githubValid: true` on the
    // strength of the recognized-but-unsupported feature alone, never
    // reaching the field that actually makes it something GitHub's own
    // chooser would reject. That wrongly counts as local `.github`-
    // inheritance coverage, letting a viewer eligible for blank issues
    // file one despite the owner's inherited policy disallowing it. Only
    // the first one found is kept — later ones don't change the verdict,
    // they just confirm it.
    let unsupportedReason: string | undefined
    // `type` is optional but GitHub's top-level syntax table still types
    // it as String, same gap as `name`/`description`/`title` above (bot
    // review, tiann/hapi#2147, follow-up — found during the audit of
    // that round's fix, not separately flagged). The bare `asString`
    // check below only ever caught a non-string value by treating it as
    // "absent" rather than rejecting it — for a LITERAL Boolean/number
    // `type` this silently dropped the key entirely (no unsupportedReason
    // set at all); for an unquoted Boolean-word `type: Yes` it silently
    // treated it as a normal, if unsupported, feature name, still
    // returning githubValid: true, exactly backwards from what GitHub's
    // own chooser would do with a type GitHub's backend reads as Boolean.
    const typeReason = invalidTopLevelStringReason(cstDoc, 'type', obj.type)
    if (typeReason) {
        return { id, name, kind: 'unsupported', reason: `Template's ${typeReason}`, githubValid: false }
    }
    if (asString(obj.type)) {
        unsupportedReason = 'Uses a form feature not supported yet (type)'
    }
    if (!unsupportedReason && asStringArray(obj.projects).length > 0) {
        unsupportedReason = 'Uses a form feature not supported yet (projects)'
    }

    // Seeded with every EXPLICIT id in the form up front — a field whose id
    // is generated later in iteration order must not collide with an
    // explicit id declared further down the body (generateFieldId only
    // guards against ids it has already handed out, not ones still to come).
    //
    // Two EXPLICIT ids colliding with each other is a separate, genuine
    // malformation this same pre-scan loop must also catch (bot review,
    // tiann/hapi#2147, follow-up) — GitHub rejects a form with duplicate
    // ids outright. Below, `fieldId = explicitFieldId ?? generateFieldId(...)`
    // only ever runs generateFieldId's own collision check when there's NO
    // explicit id; two fields both declaring `id: foo` would otherwise both
    // get `fieldId = 'foo'` uncaught, and since both the dialog and the hub
    // key answers by id, the second field's answer silently overwrites the
    // first's, letting one value satisfy two different required fields.
    // GitHub's own schema restricts an explicit `id` to "alpha-numeric
    // characters, `-`, and `_`" (bot review, tiann/hapi#2147, follow-up,
    // confirmed directly against GitHub's documented form-schema syntax
    // table) — a stricter character set than the dialog or hub ever
    // enforced. An id outside that set (a space, punctuation, anything
    // non-ASCII) is itself malformed, same "GitHub's own chooser would
    // reject this whole form" class as every other check in this loop,
    // checked before the duplicate check below so a malformed id doesn't
    // first get silently treated as a normal, unique one.
    const VALID_EXPLICIT_ID = /^[a-zA-Z0-9_-]+$/
    const usedIds = new Set<string>()
    for (const [elementIndex, element] of bodyRaw.entries()) {
        if (element && typeof element === 'object') {
            const rawId = (element as Record<string, unknown>).id
            // Checked on presence, not on `asString`'s truthy result (bot
            // review, tiann/hapi#2147, follow-up) — the previous form let a
            // Boolean-coerced `id: true` silently fall through this whole
            // loop as "no explicit id" (asString returns undefined), skipping
            // the character-set check below entirely and letting the field
            // auto-generate one instead, same silent-acceptance gap as every
            // other check in this family: present-and-wrong must reject, not
            // degrade to absent.
            if (rawId !== undefined && typeof rawId !== 'string') {
                return { id, name, kind: 'unsupported', reason: 'Template body has a field id that is not a string', githubValid: false }
            }
            const explicitId = asString(rawId)
            // Checked on presence (`!== undefined`), not on truthiness
            // (bot review, tiann/hapi#2147, follow-up) — the previous
            // form let `id: ""` fall through this whole block as "no
            // explicit id" (an empty string is falsy in JS), skipping
            // every check below and letting the field auto-generate an
            // id from its label instead of being rejected, same
            // present-and-wrong-must-reject gap as every other check in
            // this family. (A WHITESPACE-only id like `id: "   "` was
            // already correctly caught — `VALID_EXPLICIT_ID` below is an
            // allowed-charset regex that never matches a space; only the
            // fully-empty case slipped through on truthiness alone.)
            if (explicitId !== undefined) {
                // Same mechanism as every other String-typed scalar in
                // this file (bot review, tiann/hapi#2147, follow-up): an
                // unquoted `id: Yes` parses as the string "Yes" here —
                // and passes the character-set check below, since "Yes"
                // is pure letters — but GitHub's own backend reads it as
                // a Boolean, failing GitHub's "id must be a string"
                // requirement. The wrong-type/blank gaps on this key were
                // already closed above; this was the one remaining gap.
                const idNode = cstDoc.getIn(['body', elementIndex, 'id'], true)
                if (isUnquotedScalarNode(cstDoc, idNode) && GITHUB_BOOLEAN_WORDS.has(explicitId.toLowerCase())) {
                    return { id, name, kind: 'unsupported', reason: `Template body has a field id "${explicitId}" that's an unquoted word GitHub's own parser would read as a Boolean — wrap it in quotes`, githubValid: false }
                }
                if (!VALID_EXPLICIT_ID.test(explicitId)) {
                    return { id, name, kind: 'unsupported', reason: `Template body has an invalid field id "${explicitId}" (ids may only use letters, numbers, "-", and "_")`, githubValid: false }
                }
                if (usedIds.has(explicitId)) {
                    return { id, name, kind: 'unsupported', reason: `Template body has a duplicate field id "${explicitId}"`, githubValid: false }
                }
                usedIds.add(explicitId)
            }
        }
    }

    // GitHub's own rule (confirmed against its documented validation
    // errors, "Body must have unique labels") is narrower than "every
    // label must be unique": two fields sharing a label are fine as long
    // as AT LEAST ONE of them carries an explicit `id` — the `id` is
    // explicitly GitHub's own escape hatch for intentionally-identical
    // labels. It's only invalid when NEITHER field has one. This
    // parser's own `generateFieldId` used to paper over exactly that
    // case with a numeric suffix (treating it as a harmless internal
    // disambiguation), which is the bug (bot review, tiann/hapi#2147,
    // follow-up): a form GitHub itself rejects outright was instead
    // accepted as normal and usable, wrongly counting as local
    // `.github`-inheritance coverage.
    const idlessLabels = new Set<string>()
    const fields: IssueFormField[] = []
    for (const [elementIndex, element] of bodyRaw.entries()) {
        if (!element || typeof element !== 'object') {
            return { id, name, kind: 'unsupported', reason: 'Template body contains a malformed element', githubValid: false }
        }
        const elObj = element as Record<string, unknown>

        // GitHub documents this as its own validation error, "Body[i]: `x`
        // is not a permitted key" (bot review, tiann/hapi#2147, follow-up,
        // confirmed directly against GitHub's validation-errors page: "An
        // unexpected key... was provided at the same indentation level as
        // `type` and `attributes`") — a sibling rule to the attribute-key
        // check just below, one level shallower: this one's about keys on
        // the body ELEMENT itself (`type`/`id`/`attributes`/`validations`,
        // the exact set this parser already reads from `elObj`), not keys
        // nested inside `attributes:`. An unrecognized key here was never
        // checked at all.
        const unexpectedElementKey = Object.keys(elObj).find(key => !PERMITTED_BODY_ELEMENT_KEYS.has(key))
        if (unexpectedElementKey !== undefined) {
            return { id, name, kind: 'unsupported', reason: `Template body has a field with an unexpected key "${unexpectedElementKey}"`, githubValid: false }
        }

        const type = elObj.type
        const attrs = asRecord(elObj.attributes)

        // GitHub documents this as its own validation error, "Body[i]: `x`
        // is not a permitted attribute" (bot review, tiann/hapi#2147,
        // follow-up, confirmed directly against GitHub's validation-errors
        // page) — an unrecognized key inside a field's `attributes:` block
        // invalidates the whole form, the same "GitHub's own chooser would
        // reject this" class as the unexpected-top-level-key check above,
        // one level deeper. This parser read only the attributes it knew
        // about and silently ignored anything extra, which could let a
        // malformed template still classify as usable.
        const permittedAttrs = typeof type === 'string' ? PERMITTED_FIELD_ATTRIBUTES[type] : undefined
        if (permittedAttrs) {
            const unexpectedAttr = Object.keys(attrs).find(key => !permittedAttrs.has(key))
            if (unexpectedAttr !== undefined) {
                return { id, name, kind: 'unsupported', reason: `A "${type}" field has an unexpected attribute "${unexpectedAttr}"`, githubValid: false }
            }
        }

        // GitHub's own element-keys table types `validations` as Map for
        // every field type, including `upload` (its own "Validations for
        // upload" section documents `required`/`accept`) — `asRecord`
        // alone silently coerces a non-object value to `{}`, same
        // "accept it as absent" shape as every other silent-acceptance gap
        // fixed this round, just for a Map-typed key instead of
        // String/Integer. Checked here, above the per-type dispatch below,
        // because `upload` (and `markdown`) `continue`/return before ever
        // reaching the field-level checks further down — this is the one
        // placement that actually runs for every type GitHub lets carry a
        // `validations` key (bot review, tiann/hapi#2147, follow-up: the
        // original check only ran for input/textarea/dropdown/checkboxes).
        if (elObj.validations !== undefined && (typeof elObj.validations !== 'object' || elObj.validations === null || Array.isArray(elObj.validations))) {
            return { id, name, kind: 'unsupported', reason: `A "${type}" field has a "validations" value that is not a map`, githubValid: false }
        }
        // Checked BEFORE the type-specific allow-list below, and
        // unconditionally for every type including `markdown` (bot
        // review, tiann/hapi#2147, follow-up: the allow-list has no
        // `markdown` entry at all, so without this, a markdown
        // element's `validations: { off: true }` was never checked for
        // anything) — see GITHUB_FORBIDDEN_KEYS' own comment for why
        // this is a context-independent rule, not a per-type one.
        if (elObj.validations !== undefined) {
            const forbiddenValidationsKey = Object.keys(asRecord(elObj.validations)).find(key => GITHUB_FORBIDDEN_KEYS.has(key))
            if (forbiddenValidationsKey !== undefined) {
                return { id, name, kind: 'unsupported', reason: `A "${type}" field has a forbidden validations key "${forbiddenValidationsKey}"`, githubValid: false }
            }
        }
        // Same mechanism as the attributes allow-list just above, for
        // `validations:` instead — see PERMITTED_VALIDATIONS_KEYS' own
        // comment for why this one had no check at all until now (bot
        // review, tiann/hapi#2147, follow-up). Placed at this same
        // hoisted spot for the same reason the Map-shape check above is:
        // `upload`/`markdown` never reach the field-level checks further
        // down.
        const permittedValidationsKeys = typeof type === 'string' ? PERMITTED_VALIDATIONS_KEYS[type] : undefined
        if (permittedValidationsKeys && elObj.validations !== undefined) {
            const unexpectedValidationsKey = Object.keys(asRecord(elObj.validations)).find(key => !permittedValidationsKeys.has(key))
            if (unexpectedValidationsKey !== undefined) {
                return { id, name, kind: 'unsupported', reason: `A "${type}" field has an unexpected validations key "${unexpectedValidationsKey}"`, githubValid: false }
            }
        }

        if (type === 'markdown') {
            // `attributes.value` is required for a markdown element — GitHub
            // rejects a form missing it outright (bot review,
            // tiann/hapi#2147, follow-up). Substituting '' used to let a
            // form with this exact malformation parse as a normal, usable
            // field (never caught by any check elsewhere, since markdown
            // carries no label/options to validate) — one GitHub's own
            // chooser would reject, but Boards' own `.github`-inheritance
            // logic would still have counted it as valid local coverage.
            // Reuses the same wrong-type/blank/unquoted-boolean-word check
            // every other String attribute in this file now gets (bot
            // review, tiann/hapi#2147, follow-up) — the bespoke `!value`
            // check above only ever caught "missing" and "literal
            // Boolean," not a whitespace-only value or an unquoted
            // GitHub-boolean word (`value: Yes`), the two gaps closed
            // everywhere else this round.
            const invalidReason = invalidAttributeStringReason(cstDoc, elementIndex, 'value', attrs.value)
            if (invalidReason) {
                return { id, name, kind: 'unsupported', reason: `A "markdown" field has an invalid ${invalidReason}`, githubValid: false }
            }
            const value = asString(attrs.value)
            if (!value) {
                return { id, name, kind: 'unsupported', reason: 'A "markdown" field is missing a value', githubValid: false }
            }
            fields.push({ kind: 'markdown', value })
            continue
        }

        // `upload` is a real, GitHub-recognized field type (review finding,
        // tiann/hapi#2147, follow-up) — HAPI doesn't render a file picker,
        // so it's still `unsupported` for Boards' own filing path, but it's
        // a type GitHub itself accepts, same "deliberately unsupported
        // feature" treatment as the top-level `type:`/`projects:` keys
        // below. Falling through to the generic unsupported-type branch's
        // githubValid: false would wrongly count an upload-only template
        // as having NO local coverage, letting the owner's `.github`
        // inheritance override a form the repo's own maintainer set up on
        // purpose, GitHub's own chooser would still offer. But that's only
        // true of a genuinely well-formed upload field — one still has to
        // satisfy the same "every non-markdown field needs a label"
        // baseline GitHub enforces on every other type (cold-review
        // follow-up): a label-less upload field is malformed, not merely
        // unsupported, and GitHub's own chooser would never offer it.
        if (type === 'upload') {
            const uploadLabel = asNonBlankString(attrs.label)
            if (!uploadLabel) {
                return { id, name, kind: 'unsupported', reason: 'A "upload" field is missing a label', githubValid: false }
            }
            // `upload`'s own checks above only ever covered "missing" —
            // GitHub's "Attributes for upload" table types both `label`
            // and `description` as String the same as every other type
            // (bot review, tiann/hapi#2147, follow-up, which flagged
            // `description` specifically; `label`'s matching
            // unquoted-Boolean-word gap is the same bypass pattern, fixed
            // alongside it rather than waiting for a separate round).
            // `upload` never reaches the shared label/description checks
            // below — it returns/continues before them — so this is the
            // one place these must run for this type.
            const uploadLabelNode = cstDoc.getIn(['body', elementIndex, 'attributes', 'label'], true)
            if (isUnquotedScalarNode(cstDoc, uploadLabelNode) && GITHUB_BOOLEAN_WORDS.has(uploadLabel.toLowerCase())) {
                return { id, name, kind: 'unsupported', reason: `Field label "${uploadLabel}" is an unquoted word GitHub's own parser would read as a Boolean — wrap it in quotes`, githubValid: false }
            }
            const uploadDescriptionReason = invalidAttributeStringReason(cstDoc, elementIndex, 'description', attrs.description)
            if (uploadDescriptionReason) {
                return { id, name, kind: 'unsupported', reason: `A "upload" field has an invalid ${uploadDescriptionReason}`, githubValid: false }
            }
            // GitHub's own "Validations for upload" section documents
            // `accept` as String (bot review, tiann/hapi#2147,
            // follow-up) — the validations-map check above only confirms
            // the outer `validations:` value is a Map; it never looks at
            // what's inside, and `upload` never reaches the field-level
            // `asRecord(elObj.validations)` further down either (it
            // `continue`s before that point), so a malformed `accept`
            // still returned githubValid: true.
            const uploadAcceptReason = invalidAttributeStringReason(
                cstDoc,
                elementIndex,
                'accept',
                asRecord(elObj.validations).accept,
                'validations'
            )
            if (uploadAcceptReason) {
                return { id, name, kind: 'unsupported', reason: `A "upload" field has an invalid ${uploadAcceptReason}`, githubValid: false }
            }
            // GitHub's "Validations for upload" section also documents
            // `required` as Boolean, same as every other type — `upload`
            // never reaches the shared `required` check further down
            // this function either (bot review, tiann/hapi#2147,
            // follow-up, found alongside that round's finding).
            const uploadRequiredReason = invalidBooleanReason(cstDoc, ['body', elementIndex, 'validations', 'required'], 'required', asRecord(elObj.validations).required)
            if (uploadRequiredReason) {
                return { id, name, kind: 'unsupported', reason: `A "upload" field has an invalid ${uploadRequiredReason}`, githubValid: false }
            }
            if (!asString(elObj.id)) {
                if (idlessLabels.has(uploadLabel)) {
                    return { id, name, kind: 'unsupported', reason: `Template body has a duplicate label "${uploadLabel}" with no distinguishing id`, githubValid: false }
                }
                idlessLabels.add(uploadLabel)
            }
            // Recorded, not returned — see the top-level type:/projects:
            // comment above for why: a later field in this same body can
            // still be genuinely malformed, which must win over this.
            if (!unsupportedReason) unsupportedReason = 'Uses a form feature not supported yet (type: upload)'
            continue
        }
        if (typeof type !== 'string' || !SUPPORTED_FIELD_TYPES.has(type)) {
            return {
                id,
                name,
                kind: 'unsupported',
                reason: `Uses a form feature not supported yet (${typeof type === 'string' ? `type: ${type}` : 'missing field type'})`,
                // SUPPORTED_FIELD_TYPES already matches GitHub's full
                // documented set of issue-form field types — anything
                // outside it isn't a type GitHub itself recognizes either.
                githubValid: false
            }
        }

        const label = asNonBlankString(attrs.label)
        if (!label) {
            return { id, name, kind: 'unsupported', reason: `A "${type}" field is missing a label`, githubValid: false }
        }
        // Same mechanism as the dropdown-options check below, applied to
        // the label scalar itself (bot review, tiann/hapi#2147, follow-up):
        // an unquoted `label: Yes` parses as the plain string "Yes" here,
        // but GitHub's own backend coerces it to a Boolean, which fails
        // GitHub's "label must be a string" requirement — rejecting the
        // whole form, where this parser would otherwise accept it as a
        // normal label.
        const labelNode = cstDoc.getIn(['body', elementIndex, 'attributes', 'label'], true)
        if (isUnquotedScalarNode(cstDoc, labelNode) && GITHUB_BOOLEAN_WORDS.has(label.toLowerCase())) {
            return { id, name, kind: 'unsupported', reason: `Field label "${label}" is an unquoted word GitHub's own parser would read as a Boolean — wrap it in quotes`, githubValid: false }
        }
        if ((type === 'input' || type === 'textarea') && containsForbiddenLabelWord(label)) {
            return { id, name, kind: 'unsupported', reason: `Field "${label}" uses a word GitHub forbids in an input/textarea label ("password")`, githubValid: false }
        }
        // Every type's own attribute table includes `description` as
        // String (dropdown/checkboxes confirmed, bot review,
        // tiann/hapi#2147, follow-up — the previous round's fix only
        // covered input/textarea's richer attribute set, missing the two
        // types whose only other String attribute is `description`).
        // `placeholder`/`value`/`render` don't exist on dropdown/checkboxes
        // at all, hence the narrower list for those two.
        const attrKeysByType: Record<string, readonly string[]> = {
            input: ['description', 'placeholder', 'value'],
            textarea: ['description', 'placeholder', 'value', 'render'],
            dropdown: ['description'],
            checkboxes: ['description']
        }
        for (const attrKey of attrKeysByType[type] ?? []) {
            const reason = invalidAttributeStringReason(cstDoc, elementIndex, attrKey, attrs[attrKey])
            if (reason) {
                return { id, name, kind: 'unsupported', reason: `Field "${label}" has an invalid ${reason}`, githubValid: false }
            }
        }
        const explicitFieldId = asString(elObj.id)
        if (!explicitFieldId) {
            if (idlessLabels.has(label)) {
                return { id, name, kind: 'unsupported', reason: `Template body has a duplicate label "${label}" with no distinguishing id`, githubValid: false }
            }
            idlessLabels.add(label)
        }
        const generatedFieldId = explicitFieldId ? undefined : generateFieldId(label, usedIds)
        if (!explicitFieldId && generatedFieldId === undefined) {
            return { id, name, kind: 'unsupported', reason: `Field "${label}" generates the same identifier as another field in this form ("Labels are too similar")`, githubValid: false }
        }
        const fieldId = explicitFieldId ?? generatedFieldId as string
        const description = asString(attrs.description)
        // `validations` was already checked above, before the per-type
        // dispatch — see that comment for why it has to live there
        // instead of here (upload/markdown exit before reaching this
        // point).
        const validations = asRecord(elObj.validations)
        const requiredReason = invalidBooleanReason(cstDoc, ['body', elementIndex, 'validations', 'required'], 'required', validations.required)
        if (requiredReason) {
            return { id, name, kind: 'unsupported', reason: `Field "${label}" has a ${requiredReason}`, githubValid: false }
        }
        const required = validations.required === true
        // GitHub's "Validations for input"/"Validations for textarea"
        // tables type `min_length` as Integer, "A non-negative integer"
        // (bot review, tiann/hapi#2147, follow-up) — `asNumber` alone
        // accepts ANY finite number, including a negative or fractional
        // one, silently passing it through to `minLength` rather than
        // rejecting a template GitHub's own chooser would never have
        // offered. Only `input`/`textarea` document this key.
        if ((type === 'input' || type === 'textarea') && validations.min_length !== undefined) {
            const rawMinLength = validations.min_length
            if (typeof rawMinLength !== 'number' || !Number.isInteger(rawMinLength) || rawMinLength < 0) {
                return { id, name, kind: 'unsupported', reason: `Field "${label}" has a "min_length" value that is not a non-negative integer`, githubValid: false }
            }
        }

        if (type === 'input') {
            fields.push({
                kind: 'input',
                id: fieldId,
                label,
                description,
                placeholder: asString(attrs.placeholder),
                value: asString(attrs.value),
                required,
                minLength: asNumber(validations.min_length)
            })
        } else if (type === 'textarea') {
            fields.push({
                kind: 'textarea',
                id: fieldId,
                label,
                description,
                placeholder: asString(attrs.placeholder),
                value: asString(attrs.value),
                render: asString(attrs.render),
                required,
                minLength: asNumber(validations.min_length)
            })
        } else if (type === 'dropdown') {
            // GitHub's "Attributes for dropdown" table types `multiple`
            // as Boolean (bot review, tiann/hapi#2147, follow-up, found
            // alongside `validations.required`'s identical shape) —
            // `attrs.multiple === true` alone silently treats a quoted
            // `multiple: "true"` (a String to GitHub, failing the
            // Boolean requirement) the same as a genuinely absent key,
            // rather than rejecting the template.
            const multipleReason = invalidBooleanReason(cstDoc, ['body', elementIndex, 'attributes', 'multiple'], 'multiple', attrs.multiple)
            if (multipleReason) {
                return { id, name, kind: 'unsupported', reason: `Dropdown field "${label}" has an invalid ${multipleReason}`, githubValid: false }
            }
            // GitHub documents this as its own validation error (bot
            // review, tiann/hapi#2147, follow-up, confirmed directly
            // against GitHub's validation-errors page): an unquoted
            // option like `true`/`false` parses as a YAML Boolean, not a
            // string, and GitHub rejects the whole form over it. Checked
            // against the RAW array, before `asStringArray` below quietly
            // filters non-strings out — that filtering is exactly the bug:
            // a two-option dropdown where one option parsed as a Boolean
            // used to silently become a one-option dropdown that still
            // passed every check below, rather than the malformed template
            // it actually is.
            const rawOptions = Array.isArray(attrs.options) ? attrs.options : []
            if (rawOptions.some(option => typeof option !== 'string')) {
                return { id, name, kind: 'unsupported', reason: `Dropdown field "${label}" has an option that YAML parsed as a non-string value — wrap it in quotes`, githubValid: false }
            }
            // The check above alone isn't enough (bot review, tiann/hapi#2147,
            // follow-up): this codebase's own `yaml` dependency only coerces
            // literal `true`/`false` to a non-string — it leaves GitHub's
            // other cited examples (bare `yes`, `no`, `on`, `off`, any case)
            // as plain strings, confirmed directly by parsing them. GitHub's
            // own backend parser (the authority `githubValid` answers to)
            // coerces those too, so an unquoted `- Yes` is a string here but
            // a Boolean there, and GitHub rejects it while this parser,
            // checking only the already-resolved JS value, could not tell
            // the difference between that and a legitimately quoted `"Yes"`
            // — both arrive as the identical string. Resolved by reading
            // this specific options array from the CST instead of the
            // plain object: `parseDocument` preserves each scalar's actual
            // quote style (`PLAIN` vs `QUOTE_SINGLE`/`QUOTE_DOUBLE`), which
            // is exactly the information GitHub's own parser is reacting
            // to and this codebase's plain `.toJS()` value discards.
            // The whole `options:` sequence can itself be a YAML alias
            // (`options: *opts`, not just one item within a literal
            // array) — bot review, tiann/hapi#2147, follow-up: that
            // outer alias node has no `.items` of its own either, same
            // shape as the single-item case `isUnquotedScalarNode`
            // already resolves, just one level up. `resolveAliasNode`
            // handles both uniformly.
            const optionsNode = resolveAliasNode(cstDoc, cstDoc.getIn(['body', elementIndex, 'attributes', 'options'], true))
            if (optionsNode?.items?.some((item, i) =>
                isUnquotedScalarNode(cstDoc, item) && GITHUB_BOOLEAN_WORDS.has(String(rawOptions[i]).toLowerCase())
            )) {
                return { id, name, kind: 'unsupported', reason: `Dropdown field "${label}" has an unquoted option GitHub's own parser would read as a Boolean — wrap it in quotes`, githubValid: false }
            }
            const options = rawOptions as string[]
            if (options.length === 0) {
                return { id, name, kind: 'unsupported', reason: `Dropdown field "${label}" has no options`, githubValid: false }
            }
            // GitHub requires a dropdown's own choices to be distinct (bot
            // review, tiann/hapi#2147, follow-up) — same "genuinely
            // malformed, not merely unsupported" treatment the duplicate
            // field-id check above already gets, and for the same reason:
            // a repository whose only local form has this exact defect
            // would otherwise be wrongly treated as having valid local
            // .github-inheritance coverage.
            if (new Set(options).size !== options.length) {
                return { id, name, kind: 'unsupported', reason: `Dropdown field "${label}" has duplicate options`, githubValid: false }
            }
            // "None" is a reserved word GitHub auto-populates as the
            // non-choice option on an optional dropdown (bot review,
            // tiann/hapi#2147, follow-up, confirmed directly against
            // GitHub's validation-errors page) — a template declaring it
            // explicitly is one GitHub's own chooser rejects outright.
            // The reservation is case-insensitive (bot review,
            // tiann/hapi#2147, follow-up): the exact-case check let
            // "none" through, which GitHub's real chooser has rejected
            // the same as "None" in reports against two real repos
            // (akurganow/sound-to-patch#164, skylands-ai/skylands#72) —
            // a repo whose only local form used lowercase "none" was
            // wrongly treated as valid local .github-inheritance coverage.
            if (options.some(option => option.toLowerCase() === 'none')) {
                return { id, name, kind: 'unsupported', reason: `Dropdown field "${label}" uses a case-insensitive variant of "None", a reserved option GitHub auto-populates`, githubValid: false }
            }
            // GitHub's own per-type attribute table types `default` as
            // Integer specifically, not just String or Number — the one
            // attribute in this file's Boolean-silent-acceptance family
            // that isn't a string type (bot review, tiann/hapi#2147,
            // follow-up). A bare `typeof === 'number'` check alone still
            // accepted a fractional value (`default: 0.5`) — a number,
            // but not a valid index into the options array, and not what
            // GitHub's own schema declares — same silent-acceptance shape
            // one level more specific than the type check alone catches.
            if (attrs.default !== undefined && (typeof attrs.default !== 'number' || !Number.isInteger(attrs.default))) {
                return { id, name, kind: 'unsupported', reason: `Dropdown field "${label}" has a "default" that is not an integer`, githubValid: false }
            }
            const defaultIndex = typeof attrs.default === 'number' ? attrs.default : undefined
            // GitHub's own form-schema syntax table states this as part
            // of `default`'s own description (bot review, tiann/hapi#2147,
            // follow-up, confirmed directly against GitHub's docs): "When
            // a default option is specified, you cannot include 'None' or
            // 'n/a' as options." Unlike "None" (rejected unconditionally
            // above, per its own dedicated validation-error entry), "n/a"
            // has no such entry — this table is the only place GitHub
            // documents it, and it's explicit that the restriction is
            // conditional on `default` being set, not a blanket ban.
            if (defaultIndex !== undefined && options.some(option => option.toLowerCase() === 'n/a')) {
                return { id, name, kind: 'unsupported', reason: `Dropdown field "${label}" combines a default with the forbidden "n/a" option`, githubValid: false }
            }
            fields.push({
                kind: 'dropdown',
                id: fieldId,
                label,
                description,
                options,
                multiple: attrs.multiple === true,
                defaultIndex,
                required
            })
        } else {
            const rawOptions = Array.isArray(attrs.options) ? attrs.options : []
            const options: IssueFormCheckboxOption[] = []
            for (const [optionIndex, rawOption] of rawOptions.entries()) {
                // GitHub's own "Attributes for checkboxes" options table
                // documents exactly these two keys per option — the
                // same allow-list mechanism as PERMITTED_FIELD_ATTRIBUTES/
                // PERMITTED_VALIDATIONS_KEYS elsewhere in this file, just
                // never applied to an OPTION object before (bot review,
                // tiann/hapi#2147, follow-up): this loop read `label`/
                // `required` directly and silently ignored anything else,
                // including a forbidden key (`off`/`on`/etc) GitHub's own
                // chooser would reject the whole form over.
                const unexpectedOptionKey = Object.keys(asRecord(rawOption)).find(key => key !== 'label' && key !== 'required')
                if (unexpectedOptionKey !== undefined) {
                    return { id, name, kind: 'unsupported', reason: `Checkboxes field "${label}" has an option with an unexpected key "${unexpectedOptionKey}"`, githubValid: false }
                }
                const optionLabel = asNonBlankString(asRecord(rawOption).label)
                if (!optionLabel) {
                    return { id, name, kind: 'unsupported', reason: `Checkboxes field "${label}" has a malformed option`, githubValid: false }
                }
                // Same mechanism as the dropdown-options check above and
                // the field-label check further down, applied to a
                // checkbox option's own label (bot review, tiann/hapi#2147,
                // follow-up): an unquoted `label: Yes` parses as the plain
                // string "Yes" here, but GitHub's own backend coerces it
                // to a Boolean, which fails GitHub's "label must be a
                // string" requirement for this type too.
                const optionLabelNode = cstDoc.getIn(['body', elementIndex, 'attributes', 'options', optionIndex, 'label'], true)
                if (isUnquotedScalarNode(cstDoc, optionLabelNode) && GITHUB_BOOLEAN_WORDS.has(optionLabel.toLowerCase())) {
                    return { id, name, kind: 'unsupported', reason: `Checkboxes field "${label}" has an option labelled "${optionLabel}" that's an unquoted word GitHub's own parser would read as a Boolean — wrap it in quotes`, githubValid: false }
                }
                // GitHub's own docs state this explicitly — "Checkboxes
                // must have unique labels" — as broader than "distinct
                // within this one field": a nested checkbox option's
                // label must be unique "among its peers, as well as
                // among other input types" (bot review, tiann/hapi#2147,
                // follow-up, confirmed directly against GitHub's
                // validation-errors page, whose own example rejects a
                // checkbox option labelled "Name" against an unrelated
                // textarea field also labelled "Name"). A checkbox
                // option can never carry its own `id` (GitHub's docs:
                // "Nested checkbox elements do not support the id
                // attribute"), so every option label is checked against
                // the SAME idlessLabels pool every other idless field
                // label uses, not a separate per-field set — catching a
                // same-field duplicate the same way it catches a
                // cross-field one. This codebase's own
                // validateIssueFormAnswers checks a checked answer
                // against the field's declared option labels by string
                // match, so a duplicate makes a required-option check
                // satisfiable by an ambiguous value, and the dialog
                // renders and keys both checkboxes by that same label,
                // with no way for the user to tell which one they ticked.
                if (idlessLabels.has(optionLabel)) {
                    return { id, name, kind: 'unsupported', reason: `Checkboxes field "${label}" has an option labelled "${optionLabel}" that collides with another field's label`, githubValid: false }
                }
                idlessLabels.add(optionLabel)
                // Same bug family as `validations.required`/dropdown's
                // `multiple` (bot review, tiann/hapi#2147, follow-up,
                // found during that round's cold review): GitHub's
                // "Attributes for checkboxes" options table types a
                // checkbox option's own `required` as Boolean too, and
                // `=== true` has the identical silent-coercion shape.
                const optionRequiredReason = invalidBooleanReason(cstDoc, ['body', elementIndex, 'attributes', 'options', optionIndex, 'required'], 'required', asRecord(rawOption).required)
                if (optionRequiredReason) {
                    return { id, name, kind: 'unsupported', reason: `Checkboxes field "${label}" has an option with an invalid ${optionRequiredReason}`, githubValid: false }
                }
                options.push({ label: optionLabel, required: asRecord(rawOption).required === true })
            }
            if (options.length === 0) {
                return { id, name, kind: 'unsupported', reason: `Checkboxes field "${label}" has no options`, githubValid: false }
            }
            fields.push({ kind: 'checkboxes', id: fieldId, label, description, options, required })
        }
    }

    // Only reached once the ENTIRE body has validated clean — see the
    // top-level type:/projects: comment above. Nothing past this point
    // overrides a genuine malformation already returned earlier.
    if (unsupportedReason) {
        return { id, name, kind: 'unsupported', reason: unsupportedReason, githubValid: true }
    }

    return {
        id,
        name,
        description: asString(obj.description),
        titlePrefix: asString(obj.title),
        // GitHub's issue-form schema allows labels/assignees as either a
        // YAML list or a comma-delimited string (review finding) — the same
        // asStringListField the legacy .md parser below already uses for
        // these two fields, not the stricter array-only asStringArray.
        labels: asStringListField(obj.labels),
        assignees: asStringListField(obj.assignees),
        kind: 'form',
        fields,
        revision: hashTemplateRevision(raw)
    }
}

function splitFrontmatter(raw: string): { frontmatter: Record<string, unknown>; body: string } {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
    if (!match) {
        return { frontmatter: {}, body: raw.trim() }
    }
    try {
        const parsed = parseYaml(match[1] ?? '')
        return { frontmatter: asRecord(parsed), body: (match[2] ?? '').trim() }
    } catch {
        // Malformed frontmatter — treat the whole file as plain body, no metadata.
        return { frontmatter: {}, body: raw.trim() }
    }
}

/**
 * GitHub's docs require *some* frontmatter for a legacy `.md` to appear in
 * the chooser at all, but only document `name` as the key every real-world
 * template actually carries — `about` is universal by convention (sampled
 * across 16 major OSS repos), not confirmed as independently enforced. An
 * ordinary markdown file with no (or malformed) frontmatter isn't a
 * template candidate at all, even though `parseLegacyIssueTemplate` itself
 * stays deliberately lenient about it (review finding, tiann/hapi#2147: a
 * repository with `blank_issues_enabled: false` and only such a file would
 * otherwise have its "force a real template" setting defeated by a file
 * GitHub's own UI would never have offered). Checking only `name` closes
 * that gap without the false-negative risk of also requiring `about` for a
 * real template that happens to omit it — this check belongs at the caller
 * deciding *whether a file is a template candidate at all*, not in the
 * parser that answers *how to read one once it's accepted as a candidate* —
 * `parseLegacyIssueTemplate`'s own leniency (falling back to the filename,
 * treating a frontmatter-less file as a usable freeform template) is
 * exercised directly by callers outside Boards' own GitHub-parity discovery
 * loop and is intentionally unaffected by this.
 */
export function hasRequiredLegacyTemplateFrontmatter(raw: string): boolean {
    const { frontmatter } = splitFrontmatter(raw)
    return Boolean(asString(frontmatter.name))
}

/** YAML list or GitHub's comma-separated legacy frontmatter shorthand, both valid for `labels`/`assignees`. */
function asStringListField(value: unknown): string[] {
    if (typeof value === 'string') {
        return value.split(',').map(entry => entry.trim()).filter(Boolean)
    }
    return asStringArray(value)
}

/**
 * Parses a legacy `.github/ISSUE_TEMPLATE/*.md` template (YAML frontmatter +
 * free-text markdown body) — no structured fields, explicitly required
 * alongside `.yml` issue forms (operator decision, hapi#238: repositories
 * that haven't migrated to issue forms are a real case, not an edge case to
 * ignore).
 */
export function parseLegacyIssueTemplate(id: string, raw: string): IssueTemplate {
    const { frontmatter, body } = splitFrontmatter(raw)
    const name = asString(frontmatter.name) ?? id
    // Same "fail loudly" principle the YAML form path above already applies
    // to an unsupported `type:` (review finding, hapi#238): this UI has no
    // way to carry a GitHub issue type through creation, so silently
    // dropping a declared `type:` here would file an untyped issue despite
    // the template's own frontmatter saying otherwise.
    if (asString(frontmatter.type)) {
        return { id, name, kind: 'unsupported', reason: 'Uses a template feature not supported yet (type)', githubValid: true }
    }
    return {
        id,
        name,
        description: asString(frontmatter.about),
        titlePrefix: asString(frontmatter.title),
        labels: asStringListField(frontmatter.labels),
        assignees: asStringListField(frontmatter.assignees),
        kind: 'legacy',
        body,
        revision: hashTemplateRevision(raw)
    }
}

/**
 * `.github/ISSUE_TEMPLATE/config.yml`'s `blank_issues_enabled` flag.
 * Defaults to allowed on any parse failure — a malformed config.yml should
 * never be the reason creation is blocked entirely.
 *
 * `valid` added (review finding, tiann/hapi#2147, follow-up): that same
 * fail-open default is right for "should this repo's own blank-issue
 * check pass," but wrong for "does this count as the repo's own local
 * override of the owner's .github inheritance policy" — an unparseable
 * file provides no actual configuration to override anything with, so
 * `repoHasLocalIssueTemplateCoverage` needs to tell the two apart.
 *
 * A YAML scalar or sequence (`raw: "true"`, `raw: "- a\n- b"`) parses
 * without throwing, so the try/catch alone isn't enough (review finding,
 * tiann/hapi#2147, follow-up) — `asRecord` silently coerces either into
 * `{}`, which would otherwise read as "parsed to an empty-but-valid
 * config" and count as a local override with nothing in it. Requiring the
 * parsed doc itself to be a plain object closes that gap.
 */
export function parseIssueTemplateConfig(raw: string): { blankIssuesEnabled: boolean; valid: boolean } {
    try {
        const doc = parseYaml(raw)
        if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
            return { blankIssuesEnabled: true, valid: false }
        }
        const obj = asRecord(doc)
        // A genuinely empty mapping (`{}`, zero keys) is GitHub-equivalent
        // to no config.yml at all — confirmed live (review finding,
        // tiann/hapi#2147, follow-up): an org `.github` repo's marker
        // contact_links still resolved for a target whose only local file
        // was an empty config.yml, same as if that file didn't exist. A
        // declared key with an empty value (`contact_links: []`) still
        // counts as real configuration; only zero keys doesn't.
        if (Object.keys(obj).length === 0) {
            return { blankIssuesEnabled: true, valid: false }
        }
        return { blankIssuesEnabled: obj.blank_issues_enabled !== false, valid: true }
    } catch {
        return { blankIssuesEnabled: true, valid: false }
    }
}
