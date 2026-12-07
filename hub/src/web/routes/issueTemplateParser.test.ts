import { describe, expect, it } from 'bun:test'
import { hasRequiredLegacyTemplateFrontmatter, parseIssueFormYaml, parseIssueTemplateConfig, parseLegacyIssueTemplate } from './issueTemplateParser'

describe('parseIssueFormYaml', () => {
    // Regression (bot review, tiann/hapi#2147, follow-up): `parseDocument`
    // itself never throws (malformed YAML surfaces in `.errors` instead),
    // but its own `.toJS()` conversion step CAN throw independently of
    // `.errors` — confirmed directly: an anchor/alias expansion deep
    // enough to look like a resource-exhaustion attack throws "Excessive
    // alias count..." from `.toJS()` with `.errors` still empty. The
    // plain `parse()` this parser used before wrapped both the parse and
    // the convert step in one call, so the surrounding try/catch already
    // covered this; splitting the two steps dropped that coverage for
    // the convert half, which would otherwise crash whatever caller is
    // listing every template in a repo over one malformed file.
    it('is unsupported, not throwing, when the YAML itself parses but toJS() throws', () => {
        const yaml = `
a: &a ["x","x","x","x","x","x","x","x","x"]
b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]
c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]
d: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]
e: [*d,*d,*d,*d,*d,*d,*d,*d,*d]
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('parses a real-shaped bug-report form with every supported field kind', () => {
        const yaml = `
name: Bug report
description: File a bug report
title: "[Bug]: "
labels: ["bug", "triage"]
assignees:
  - octocat
body:
  - type: markdown
    attributes:
      value: Thanks for taking the time to fill this out!
  - type: input
    id: contact
    attributes:
      label: Contact Details
      placeholder: ex. email@example.com
    validations:
      required: false
  - type: textarea
    id: what-happened
    attributes:
      label: What happened?
      render: shell
    validations:
      required: true
  - type: dropdown
    id: version
    attributes:
      label: Version
      options:
        - "1.0.2"
        - "1.0.3"
      default: 0
    validations:
      required: true
  - type: dropdown
    id: browsers
    attributes:
      label: Browsers
      multiple: true
      options: [Firefox, Chrome, Safari]
  - type: checkboxes
    id: terms
    attributes:
      label: Code of Conduct
      options:
        - label: I agree to follow this project's Code of Conduct
          required: true
`
        const template = parseIssueFormYaml('bug_report.yml', yaml)
        expect(template.kind).toBe('form')
        if (template.kind !== 'form') return
        expect(template.name).toBe('Bug report')
        expect(template.titlePrefix).toBe('[Bug]: ')
        expect(template.labels).toEqual(['bug', 'triage'])
        expect(template.assignees).toEqual(['octocat'])
        expect(template.fields).toHaveLength(6)
        expect(template.fields[0]).toEqual({ kind: 'markdown', value: 'Thanks for taking the time to fill this out!' })
        expect(template.fields[1]).toMatchObject({ kind: 'input', id: 'contact', label: 'Contact Details', required: false })
        expect(template.fields[2]).toMatchObject({ kind: 'textarea', id: 'what-happened', render: 'shell', required: true })
        expect(template.fields[3]).toMatchObject({ kind: 'dropdown', id: 'version', multiple: false, defaultIndex: 0, required: true })
        expect(template.fields[4]).toMatchObject({ kind: 'dropdown', id: 'browsers', multiple: true, required: false })
        expect(template.fields[5]).toMatchObject({
            kind: 'checkboxes',
            id: 'terms',
            required: false,
            options: [{ label: 'I agree to follow this project\'s Code of Conduct', required: true }]
        })
    })

    // Review finding (tiann/hapi#2147, follow-up): GitHub's own form
    // schema documents a GROUP-level `validations.required` for
    // checkboxes, distinct from any individual option's own `required` —
    // the parser was only ever capturing the per-option one.
    it('captures validations.required on the checkbox group itself, distinct from per-option required', () => {
        const yaml = `
name: Bug report
description: File a bug report
body:
  - type: checkboxes
    id: terms
    attributes:
      label: Code of Conduct
      options:
        - label: Just an optional note
    validations:
      required: true
`
        const template = parseIssueFormYaml('bug_report.yml', yaml)
        expect(template.kind).toBe('form')
        if (template.kind !== 'form') return
        expect(template.fields[0]).toMatchObject({
            kind: 'checkboxes',
            required: true,
            options: [{ label: 'Just an optional note', required: false }]
        })
    })

    // Review finding: GitHub's issue-form schema allows labels/assignees as
    // either a YAML list (covered above) or a comma-delimited string, same
    // as the legacy .md frontmatter shorthand parseLegacyIssueTemplate
    // already supports — the structured parser used the stricter array-only
    // helper for these two fields and silently dropped a template's labels
    // and assignees whenever either was written as a plain string.
    it('supports a comma-delimited string form of labels/assignees too', () => {
        const yaml = `
name: Bug report
description: File a bug report
labels: bug, needs-triage
assignees: octocat
body:
  - type: markdown
    attributes:
      value: Thanks!
  - type: input
    attributes:
      label: Contact Details
`
        const template = parseIssueFormYaml('bug_report.yml', yaml)
        expect(template.kind).toBe('form')
        if (template.kind !== 'form') return
        expect(template.labels).toEqual(['bug', 'needs-triage'])
        expect(template.assignees).toEqual(['octocat'])
    })

    it('marks the whole template unsupported for an unrecognized body-element type, not just drops that field', () => {
        const yaml = `
name: Weird form
description: A form with an unsupported field
body:
  - type: input
    id: known
    attributes:
      label: Known field
  - type: some-future-field-type
    id: unknown
    attributes:
      label: Unknown field
`
        const template = parseIssueFormYaml('weird.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.reason).toContain('some-future-field-type')
    })

    it('marks the whole template unsupported for a top-level type declaration, not silently dropped', () => {
        const yaml = `
name: Bug report
description: File a bug report
type: Bug
body:
  - type: input
    id: contact
    attributes:
      label: Contact Details
`
        const template = parseIssueFormYaml('typed.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.reason).toContain('type')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up, found during
    // the audit of the name/description/title fix): `type` is optional
    // but GitHub's top-level syntax table still types it as String — a
    // literal Boolean `type: true` used to be silently dropped entirely
    // (the bare `asString` check treated it as "absent" rather than
    // rejecting it), leaving the template to parse as valid.
    it('is genuinely invalid (githubValid: false) when type is a literal Boolean', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\ntype: true\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Same gap, unquoted-Boolean-word variant: `type: Yes` parses as text
    // here but GitHub's own backend reads it as a Boolean, failing
    // GitHub's "type must be a string" requirement — the prior test
    // above ("marks the whole template unsupported for a top-level type
    // declaration") still returns githubValid: true for `type: Bug`
    // (a genuinely valid String), so this is a different, invalid input.
    it('is genuinely invalid (githubValid: false) when type parses as a YAML boolean word', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\ntype: Yes\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('marks the whole template unsupported for a top-level projects declaration, not silently dropped', () => {
        const yaml = `
name: Bug report
description: File a bug report
projects: ["acme/2"]
body:
  - type: input
    id: contact
    attributes:
      label: Contact Details
`
        const template = parseIssueFormYaml('projected.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.reason).toContain('projects')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub types
    // `projects` as "Array or comma-delimited string," identical to
    // `labels`/`assignees` — a literal Boolean `projects: true` silently
    // fell through `asStringArray` to `[]`, leaving `unsupportedReason`
    // unset and the template still counted as valid local coverage,
    // rather than being rejected as a template GitHub's own chooser
    // would never have offered.
    it('is genuinely invalid (githubValid: false) when projects is a literal Boolean', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nprojects: true\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Same gap, unquoted-Boolean-word variant.
    it('is genuinely invalid (githubValid: false) when projects parses as a YAML boolean word', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nprojects: Yes\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('is unsupported for invalid YAML', () => {
        const template = parseIssueFormYaml('broken.yml', ': : not yaml {{{')
        expect(template.kind).toBe('unsupported')
    })

    it('is unsupported when body is missing or empty', () => {
        expect(parseIssueFormYaml('no-body.yml', 'name: No Body\ndescription: No Body').kind).toBe('unsupported')
        expect(parseIssueFormYaml('empty-body.yml', 'name: Empty\ndescription: Empty\nbody: []').kind).toBe('unsupported')
    })

    it('is unsupported when a non-markdown field is missing a label', () => {
        const missingLabel = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: field\n    attributes: {}')
        expect(missingLabel.kind).toBe('unsupported')
    })

    // GitHub's own validation-errors doc documents this as "Body[i]: label
    // contains forbidden word," disclosing exactly one example ("password")
    // on an input/textarea label (bot review, tiann/hapi#2147, follow-up).
    // A miss here is silent, not visible: `gh issue create --title --body`
    // never re-validates against the originating .yml, so this has to be
    // caught at parse time, same as every other template-validity rule.
    it('is unsupported when an input field label contains the forbidden word "password"', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: field\n    attributes:\n      label: Account Password')
        expect(template.kind).toBe('unsupported')
    })

    it('is unsupported when a textarea field label contains the forbidden word, case-insensitively', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: textarea\n    id: field\n    attributes:\n      label: Your PASSWORD here')
        expect(template.kind).toBe('unsupported')
    })

    it('does not reject a dropdown/checkboxes label containing the forbidden word — GitHub documents the rule as input/textarea-only', () => {
        const dropdown = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: field\n    attributes:\n      label: Password strength\n      options:\n        - Weak\n        - Strong')
        expect(dropdown.kind).toBe('form')
    })

    it('does not reject an ordinary label that merely shares a prefix with the forbidden word', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: field\n    attributes:\n      label: Pass/Fail Result')
        expect(template.kind).toBe('form')
    })

    // GitHub's issue-forms schema makes `id` optional (the field's rendered
    // issue-body section is keyed by label, never id) — a field without one
    // is still a valid, GitHub-accepted form, so it gets a generated id
    // rather than rejecting the whole template (review finding).
    it('generates a stable slug id for a field missing one, instead of rejecting the template', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact Details')
        expect(template.kind).toBe('form')
        if (template.kind !== 'form') return
        expect(template.fields).toEqual([{
            kind: 'input', id: 'contact-details', label: 'Contact Details', description: undefined,
            placeholder: undefined, value: undefined, required: false, minLength: undefined
        }])
    })

    // GitHub documents this exact scenario as its own validation error,
    // "Labels are too similar" (bot review, tiann/hapi#2147, follow-up),
    // confirmed directly against GitHub's docs — its own example pairs an
    // idless field against another field's *explicit* id and rejects the
    // whole form, even though the labels themselves are different strings
    // (distinct from "Body must have unique labels" above, which is about
    // literal label-text equality). This parser's own `generateFieldId`
    // used to paper over the identical-reference collision with a numeric
    // suffix (`name-us-2`) instead of rejecting, silently accepting a form
    // GitHub itself rejects outright — same "wrongly counts as local
    // .github coverage" bug as every other duplicate-identifier check here.
    it('is genuinely invalid when an idless field\'s label generates the same reference as another field\'s id', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    attributes:
      label: Name (US)
  - type: input
    id: name-us
    attributes:
      label: Something Else
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('Name (US)')
    })

    // Same rule, the other pairing: two idless fields whose DIFFERENT
    // labels both generate the same reference. Deliberately NOT an
    // underscore here (bot review, tiann/hapi#2147, follow-up) — GitHub's
    // own `parameterize` preserves underscores distinctly from the
    // separator dash, so "Name (US)" and "Name_US" do NOT actually
    // collide under real GitHub behavior (see the underscore-preserving
    // test below); using two different non-alphanumeric separator
    // sequences that both collapse to the same dash keeps this test
    // genuinely testing a real collision.
    it('is genuinely invalid when two idless fields\' different labels generate the same reference', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    attributes:
      label: Name (US)
  - type: input
    attributes:
      label: Name - US
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('Name - US')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // docs (Rails' `parameterize`) explicitly preserve underscores as
    // distinct from the separator dash — "Jolie__" stays "jolie__", not
    // collapsed or stripped like a run of dashes would be. The previous
    // version of this parser's `slugify` replaced ANY non-alphanumeric
    // character with a dash, silently turning an underscore into one too,
    // so "Name_US" and "Name-US" wrongly collided here even though GitHub
    // itself would see them as two distinct references.
    it('does not falsely collide an underscored label with a dashed one', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    attributes:
      label: Name_US
  - type: input
    attributes:
      label: Name-US
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('form')
    })

    // Regression (Meta review, tiann/hapi#2147, follow-up): GitHub's own
    // "Labels are too similar" mechanism (Rails' `parameterize`)
    // transliterates accented Latin characters before slugifying
    // ("Café" -> "cafe"), not just strips them. Missing that step meant
    // this parser silently missed a real collision an accented label
    // creates against its unaccented counterpart.
    it('is genuinely invalid when an accented label collides with its unaccented counterpart', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    attributes:
      label: Café
  - type: input
    attributes:
      label: Cafe
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // The other direction (Meta review, tiann/hapi#2147, follow-up): a
    // naive strip-non-ASCII approach (no transliteration) makes "Café"
    // and "Caf" collide ("café" and "caf" both reduce to "caf" once the
    // accented é is simply deleted), but Rails' real transliteration
    // keeps them distinct ("cafe" vs "caf") — GitHub would accept this
    // form. Rejecting it would be a false reject, the worse direction:
    // it blocks a legitimately valid, non-English template outright.
    it('does not falsely collide an accented label with an unrelated short label', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    attributes:
      label: Café
  - type: input
    attributes:
      label: Caf
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('form')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // cited reference algorithm (Rails' i18n transliterator) maps
    // Turkish dotless `ı` to ASCII "i" — a character with no
    // combining-mark decomposition, so NFD-strip alone misses it, same
    // "no decomposition, needs an explicit map" shape already handled
    // for ß/æ/œ/ø/þ/ð/ł. "Başlık" and "Baslik" both reduce to "baslik"
    // under Rails, a genuine GitHub-side "Labels are too similar"
    // collision this parser previously missed (generating "basl-k" vs
    // "baslik" — two different, non-colliding ids).
    it('is genuinely invalid when a Turkish dotless-ı label collides with its ASCII counterpart', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    attributes:
      label: Başlık
  - type: input
    attributes:
      label: Baslik
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (cold-review follow-up, same round): the Turkish-ı fix
    // above was found by walking Rails' FULL DEFAULT_APPROXIMATIONS table
    // for every no-decomposition character still unhandled, not just the
    // bot's one repro. Catalan's geminated-l (`ŀ`, a real, live-used
    // character — "coŀlateral") is one of three found that way; it
    // reduces to plain "l" under Rails the same as `ı` reduces to "i".
    it('is genuinely invalid when a Catalan geminated-l label collides with its plain-l counterpart', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    attributes:
      label: Coŀlapse
  - type: input
    attributes:
      label: Collapse
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): this is the
    // finding that revealed the PREVIOUS fixes' underlying mechanism
    // (Unicode NFD decompose-and-strip) was never actually faithful to
    // Rails' real algorithm — confirmed directly against the i18n gem's
    // own `transliterate` method, which does a flat single-codepoint
    // table lookup with ZERO decomposition, substituting "?" (a
    // separator, once `slugify`'s cleanup runs) for anything not in its
    // table. Vietnamese "ậ" (a + combining-circumflex +
    // combining-dot-below) isn't in Rails' table at all — Rails
    // produces "c-p-nh-t" for "Cập nhật", but NFD-decompose-and-strip
    // (the parser's old mechanism) produced "cap-nhat", a real base
    // letter guess Rails never makes. An idless field labeled
    // "Cập nhật" now has to collide with an explicit id "c-p-nh-t" on
    // another field, exactly the way GitHub's own chooser would reject
    // it.
    it('is genuinely invalid when a Vietnamese label collides with an unrelated explicit id', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    id: c-p-nh-t
    attributes:
      label: Unrelated field
  - type: input
    attributes:
      label: Cập nhật
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): confirmed
    // directly against Rails' own source
    // (ActiveSupport::Multibyte::Unicode.tidy_bytes(string).unicode_normalize(:nfc),
    // then THAT composed result is handed to the flat-lookup
    // transliterator) — Unicode allows the same visible text two ways:
    // "è" as one precomposed codepoint (in RAILS_TRANSLITERATION_MAP) or
    // as "e" + a standalone combining grave accent (not individually
    // listed — only precomposed letters are). Without normalizing to
    // NFC first, this parser's lookup left the combining mark unmapped,
    // producing a DIFFERENT generated id for the decomposed spelling
    // than the precomposed one — a collision GitHub's own parameterize
    // (which composes first) catches, that this parser missed.
    it('is genuinely invalid when a decomposed-form label collides with its precomposed-equivalent explicit id', () => {
        const decomposedLabel = 'Crème' // "e" + combining grave accent (U+0300), not the precomposed "è"
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    id: creme
    attributes:
      label: Unrelated field
  - type: input
    attributes:
      label: ${decomposedLabel}
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // documented rule is "Body must have unique labels" for fields with
    // no distinguishing id — this parser's generateFieldId used to paper
    // over exactly this case with a numeric suffix, silently accepting a
    // form GitHub itself rejects outright.
    it('is genuinely invalid when two fields with no explicit id share the same label', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    attributes:
      label: Name
  - type: input
    attributes:
      label: Name
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('Name')
    })

    // GitHub's own escape hatch: supplying an explicit id on at least one
    // of two identically-labeled fields is a valid, documented way to
    // keep them distinct — must not be caught by the check above.
    it('allows two fields with the same label when at least one has an explicit id', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: input
    attributes:
      label: Name
  - type: input
    id: name_2
    attributes:
      label: Name
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('form')
    })

    it('parses validations.min_length for input/textarea fields', () => {
        const yaml = `
name: Bug
description: Bug
body:
  - type: textarea
    id: repro
    attributes:
      label: Reproduction steps
    validations:
      required: true
      min_length: 100
`
        const template = parseIssueFormYaml('x.yml', yaml)
        expect(template.kind).toBe('form')
        if (template.kind !== 'form') return
        const field = template.fields[0]
        expect(field?.kind === 'textarea' && field.minLength).toBe(100)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's
    // "Validations for input"/"Validations for textarea" tables type
    // `min_length` as Integer, "A non-negative integer" — `asNumber`
    // alone accepted any finite number, including a negative one,
    // silently passing it through rather than rejecting the template.
    it('is genuinely invalid (githubValid: false) when min_length is negative', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      min_length: -1'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Same gap, fractional variant: GitHub types min_length as Integer,
    // not just a non-negative Number.
    it('is genuinely invalid (githubValid: false) when min_length is fractional', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: textarea\n    attributes:\n      label: Contact\n    validations:\n      min_length: 0.5'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Wrong-type variant: a quoted, non-numeric min_length is neither an
    // Integer nor coercible to one.
    it('is genuinely invalid (githubValid: false) when min_length is not a number', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      min_length: "oops"'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub
    // documents `validations.required` as Boolean — `validations.required
    // === true` alone treats EVERY other value as "not required" rather
    // than rejecting a genuinely malformed one. A non-boolean-word string
    // satisfies neither a literal Boolean nor GitHub's own Boolean-word
    // coercion, so it fails outright.
    it('is genuinely invalid (githubValid: false) when required is a non-boolean-word string', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      required: banana'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Inverted variant of the usual unquoted-Boolean-word check: here an
    // UNQUOTED boolean word (`required: yes`) is exactly what GitHub's
    // own backend coerces to a valid Boolean, so it must NOT be rejected
    // — only a QUOTED one (`required: "yes"`) is a String to GitHub,
    // which fails the Boolean requirement.
    it('allows an unquoted Boolean-word required, but rejects a quoted one', () => {
        const unquoted = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      required: yes'
        )
        expect(unquoted.kind).toBe('form')
        const quoted = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      required: "yes"'
        )
        expect(quoted.kind).toBe('unsupported')
        expect(quoted.kind === 'unsupported' && quoted.githubValid).toBe(false)
    })

    it('is genuinely invalid (githubValid: false) when required is a number', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      required: 5'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Same gap, upload variant: `upload` never reaches the shared
    // `required` check above either (it returns/continues before that
    // point), same bypass pattern as its own `validations.accept` gap
    // fixed earlier this round.
    it('is genuinely invalid (githubValid: false) when an upload field has a non-boolean-word required', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: upload\n    id: screenshots\n    attributes:\n      label: Screenshots\n    validations:\n      required: banana'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): unlike
    // `attributes`/top-level/body-element keys, `validations` had no
    // allow-list check at all — the parser just read `.required`/
    // `.min_length`/`.accept` directly and silently ignored anything
    // else, including one of GitHub's own documented "Forbidden keys"
    // (y/yes/n/no/true/false/on/off, any case — confirmed directly
    // against GitHub's validation-errors page). `validations: { off:
    // true }` still classified as a usable, githubValid form.
    it('is genuinely invalid (githubValid: false) when validations uses a forbidden key', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      off: true'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Same gap, upload variant: unlike `upload`'s OTHER validations-
    // content checks (accept/required), which each needed their own
    // call because `upload` never reaches the field-level checks
    // further down, this new allow-list lives at the SAME hoisted spot
    // the Map-shape check already uses — the one placement that runs
    // for every type before the per-type dispatch — so it covers
    // `upload` automatically, with no separate call needed.
    it('is genuinely invalid (githubValid: false) when an upload field has validations with a forbidden key', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: upload\n    id: screenshots\n    attributes:\n      label: Screenshots\n    validations:\n      off: true'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): the
    // forbidden-key check above is the one place PERMITTED_VALIDATIONS_KEYS
    // doesn't reach at all — `markdown` has no entry in that allow-list
    // (no documented "Validations for markdown" section), so an
    // otherwise-valid form with an input AND a markdown element whose
    // own `validations: { off: true }` still passed as a usable,
    // githubValid form before this check existed.
    it('is genuinely invalid (githubValid: false) when a markdown element has validations with a forbidden key', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n  - type: markdown\n    attributes:\n      value: Hi\n    validations:\n      off: true'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): checkbox
    // options were never checked for an unexpected key at all — the
    // loop reads `label`/`required` directly and silently ignores
    // anything else, including a GitHub-forbidden key placed alongside
    // a perfectly valid `label`.
    it('is genuinely invalid (githubValid: false) when a checkbox option has an unexpected key', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: checkboxes\n    attributes:\n      label: C\n      options:\n        - label: A\n          off: true'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Same bug family, dropdown's `multiple` attribute instead of
    // `validations.required` (bot review, tiann/hapi#2147, follow-up) —
    // GitHub's "Attributes for dropdown" table types `multiple` as
    // Boolean too, and `attrs.multiple === true` has the identical
    // silent-coercion shape.
    it('is genuinely invalid (githubValid: false) when dropdown multiple is a non-boolean-word string', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    attributes:\n      label: D\n      multiple: banana\n      options:\n        - A\n        - B'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('allows an unquoted Boolean-word dropdown multiple, but rejects a quoted one', () => {
        const unquoted = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    attributes:\n      label: D\n      multiple: yes\n      options:\n        - A\n        - B'
        )
        expect(unquoted.kind).toBe('form')
        const quoted = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    attributes:\n      label: D\n      multiple: "yes"\n      options:\n        - A\n        - B'
        )
        expect(quoted.kind).toBe('unsupported')
        expect(quoted.kind === 'unsupported' && quoted.githubValid).toBe(false)
    })

    // Same bug family, a checkbox option's own `required` instead of
    // the field-level `validations.required` (bot review, tiann/hapi#2147,
    // follow-up, found during cold review of the dropdown-multiple fix).
    it('is genuinely invalid (githubValid: false) when a checkbox option required is a non-boolean-word string', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: checkboxes\n    attributes:\n      label: C\n      options:\n        - label: A\n          required: banana'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('allows an unquoted Boolean-word checkbox option required, but rejects a quoted one', () => {
        const unquoted = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: checkboxes\n    attributes:\n      label: C\n      options:\n        - label: A\n          required: yes'
        )
        expect(unquoted.kind).toBe('form')
        const quoted = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: checkboxes\n    attributes:\n      label: C\n      options:\n        - label: A\n          required: "yes"'
        )
        expect(quoted.kind).toBe('unsupported')
        expect(quoted.kind === 'unsupported' && quoted.githubValid).toBe(false)
    })

    it('is unsupported when a dropdown or checkboxes field has no options', () => {
        const dropdown = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: d\n    attributes:\n      label: D\n      options: []')
        expect(dropdown.kind).toBe('unsupported')
        const checkboxes = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: checkboxes\n    id: c\n    attributes:\n      label: C\n      options: []')
        expect(checkboxes.kind).toBe('unsupported')
    })

    // Review finding (tiann/hapi#2147): GitHub requires `name` on an issue
    // form — a file missing it used to fall back to the filename and be
    // accepted as usable, even though GitHub's own chooser would never
    // have offered it, letting it wrongly suppress .github inheritance.
    it('is unsupported when name is missing, rather than falling back to the filename', () => {
        const template = parseIssueFormYaml('x.yml', 'body:\n  - type: markdown\n    attributes:\n      value: Hi')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Not on GitHub's own syntax/validation-errors doc pages (checked
    // directly), but confirmed real via GitHub's own in-editor error,
    // quoted verbatim in multiple independent real-world repos: "Name is
    // too short (minimum is 3 characters)" (bot review, tiann/hapi#2147,
    // follow-up) — a 2-character name (including non-Latin scripts, where
    // this has actually bitten people) is rejected; 3 passes.
    it('is unsupported when name is shorter than 3 characters', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bg\ndescription: Bug\nbody:\n  - type: textarea\n    attributes:\n      label: What happened?')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('is unsupported for a 2-character non-Latin name — length, not Latin-script assumptions', () => {
        const template = parseIssueFormYaml('x.yml', 'name: 버그\ndescription: Bug\nbody:\n  - type: textarea\n    attributes:\n      label: What happened?')
        expect(template.kind).toBe('unsupported')
    })

    it('a name of exactly 3 characters meets the minimum and is not rejected on length', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: textarea\n    attributes:\n      label: What happened?')
        expect(template.kind).toBe('form')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's
    // top-level syntax table types `name` as String, same as
    // `description`/`title` — an unquoted `name: Yes` parses as text
    // here but GitHub's own backend coerces it to a Boolean.
    it('is unsupported when name parses as a YAML boolean word', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Yes\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (Meta review, tiann/hapi#2147, follow-up): GitHub's own
    // top-level syntax table documents exactly eight permitted keys
    // (name/description/body/assignees/labels/title/type/projects) and
    // rejects a form with any other top-level key outright — nothing
    // here ever checked for this. The same mechanism also closes
    // GitHub's separate "Forbidden keys" rule (y/yes/true/off/...): a
    // key outside the permitted set is rejected regardless of what it
    // looks like, with no separate boolean-ish-name list to maintain.
    it('is genuinely invalid when the template has an unexpected top-level key', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nhello: world\nbody:\n  - type: input\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('hello')
    })

    // Review finding (tiann/hapi#2147): `description` is required alongside
    // `name` per GitHub's own top-level syntax table — a form missing it
    // used to be accepted as usable anyway.
    it('is unsupported when description is missing', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (Meta review, tiann/hapi#2147, follow-up): GitHub's own
    // docs state this explicitly — "Empty strings, or strings consisting
    // of only whitespaces, are also not permissible when the field
    // expects a string" — for both a top-level key and a field's label.
    // A bare truthiness check only ever caught an empty string, not a
    // whitespace-only one, which is truthy in JS.
    it('is unsupported when description is only whitespace', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: "   "\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): an unquoted
    // top-level `description: Yes` parses as text here while GitHub's
    // own backend reads it as a Boolean, failing GitHub's "description
    // must be a string" requirement — the same gap already fixed for
    // field-level label/description, now closed at the top level too.
    it('is unsupported when description parses as a YAML boolean word', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Yes\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('is unsupported when a field label is only whitespace', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: "   "')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): `title` is
    // optional, but GitHub's top-level syntax table still types it as
    // String — an unquoted `title: true` parses as a Boolean (this
    // codebase's own yaml library coerces literal true/false, same as it
    // does everywhere else in this file), and `asString` alone would
    // silently treat that as "not provided" rather than rejecting the
    // template, same silent-acceptance gap as every other key in this
    // family.
    it('is unsupported when title parses as a YAML boolean', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\ntitle: true\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up, same round as the
    // Boolean-title check above): a type-only check passes a whitespace-
    // only string, which GitHub's own docs reject the same way as an empty
    // one — the title check missed the blank case the label/description/
    // assignees/labels checks already handle.
    it('is unsupported when title is only whitespace', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\ntitle: "   "\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('allows an ordinary string title, and omitting it entirely', () => {
        const withTitle = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\ntitle: "[Bug]: "\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(withTitle.kind).toBe('form')
        const withoutTitle = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(withoutTitle.kind).toBe('form')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): `assignees`/
    // `labels` accept an Array or a comma-delimited string — a whitespace-
    // only STRING is GitHub's own cited example of the "key must be a
    // string" error (its docs use `assignees: "      "` verbatim).
    // `asStringListField` alone would silently trim/filter that to an
    // empty array ("no assignees declared") instead of rejecting the
    // template.
    it('is unsupported when assignees is a whitespace-only string', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nassignees: "      "\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('is unsupported when labels is a whitespace-only string', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nlabels: "   "\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub types
    // `labels`/`assignees` as "Array or comma-delimited string" — a
    // literal Boolean satisfies neither, but `asStringListField` alone
    // silently fell through to `asStringArray`, which returns `[]` for
    // any non-array, non-string value ("no labels declared") instead of
    // rejecting the template.
    it('is genuinely invalid (githubValid: false) when labels is a literal Boolean', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nlabels: true\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('is genuinely invalid (githubValid: false) when assignees is a literal Boolean', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nassignees: false\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Same gap, unquoted-Boolean-word variant: `labels: Yes` parses as
    // the one-item comma-delimited string "Yes" here, but GitHub's own
    // backend reads it as a Boolean, satisfying neither valid type.
    it('is genuinely invalid (githubValid: false) when labels parses as a YAML boolean word', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nlabels: Yes\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    it('allows a comma-delimited assignees string and an empty assignees array', () => {
        const withString = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nassignees: "octocat, hubot"\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(withString.kind).toBe('form')
        const withEmptyArray = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nassignees: []\nbody:\n  - type: input\n    attributes:\n      label: Contact')
        expect(withEmptyArray.kind).toBe('form')
    })

    // Review finding (tiann/hapi#2147): GitHub's own docs document "Body
    // must contain at least one non-markdown field" as a validation error —
    // markdown elements are static text, never submitted, so a body made
    // of only markdown collects no input at all.
    it('is unsupported when the body contains only markdown elements', () => {
        const template = parseIssueFormYaml('x.yml', 'name: Bug\ndescription: Bug\nbody:\n  - type: markdown\n    attributes:\n      value: Hi\n  - type: markdown\n    attributes:\n      value: There')
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Review finding (tiann/hapi#2147, follow-up): `upload` is a real,
    // GitHub-recognized field type — unlike a genuinely malformed or
    // unrecognized one, GitHub's own chooser still offers a form that
    // uses it, so it must count as githubValid: true for .github
    // inheritance-coverage purposes, even though Boards itself can't
    // render a file picker and still excludes the template from filing.
    it('is unsupported but githubValid when the body uses an upload field', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: upload\n    id: screenshots\n    attributes:\n      label: Screenshots'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(true)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): an upload field
    // still has to satisfy the same "every non-markdown field needs a
    // label" baseline every other field type is held to — a label-less
    // one is genuinely malformed, not a form GitHub's own chooser would
    // ever offer, so it must not get the upload type's githubValid: true
    // treatment.
    it('is genuinely invalid (githubValid: false), not merely unsupported, when an upload field has no label', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: upload\n    id: screenshots\n    attributes: {}'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub
    // documents "Validations for upload" (required, accept) just like
    // every other type, but the validations-map check used to live past
    // the upload branch's own early `continue` — a well-formed upload
    // field with a malformed `validations` still returned
    // githubValid: true, letting a template GitHub's own chooser would
    // reject still count as valid local .github inheritance coverage.
    it('is genuinely invalid (githubValid: false) when an upload field has a non-map validations value', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: upload\n    id: screenshots\n    attributes:\n      label: Screenshots\n    validations: "yes"'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's
    // "Attributes for upload" table types `description` as String — the
    // upload branch checked `label`'s presence but never `description`
    // at all, so an unquoted Boolean (`description: true`) still
    // returned githubValid: true.
    it('is genuinely invalid (githubValid: false) when an upload field has a non-string description', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: upload\n    id: screenshots\n    attributes:\n      label: Screenshots\n      description: true'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Same bug, label variant: the upload branch's own label check only
    // caught "missing," not the unquoted-GitHub-Boolean-word case every
    // other type's label already gets checked for.
    it('is genuinely invalid (githubValid: false) when an upload field has an unquoted Boolean-word label', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: upload\n    id: screenshots\n    attributes:\n      label: Yes'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // "Validations for upload" section documents `accept` as String —
    // the outer validations-map check confirms `validations:` itself is
    // a Map, but never looked at what's inside it for upload, so a
    // non-string `accept` (a Boolean) still produced githubValid: true.
    it('is genuinely invalid (githubValid: false) when an upload field has a non-string validations.accept', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: upload\n    id: screenshots\n    attributes:\n      label: Screenshots\n    validations:\n      accept: true'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): the upload
    // field used to return githubValid: true immediately, before the
    // parser ever reached a later field in the same body — so a
    // genuinely malformed field AFTER a well-formed upload field was
    // never caught, and the template wrongly counted as local .github
    // inheritance coverage despite being something GitHub's own chooser
    // would reject outright.
    it('is genuinely invalid, not githubValid, when a well-formed upload field is followed by a malformed one', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: upload\n    id: screenshots\n    attributes:\n      label: Screenshots\n  - type: input\n    id: contact\n    attributes: {}'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('label')
    })

    // Same bug, top-level variant (bot review, tiann/hapi#2147,
    // follow-up): the top-level type:/projects: branches had the same
    // early-return shape as the field-level upload case above.
    it('is genuinely invalid, not githubValid, when a top-level type: is followed by a malformed field', () => {
        const yaml = `
name: Bug report
description: File a bug report
type: Bug
body:
  - type: input
    id: contact
    attributes: {}
`
        const template = parseIssueFormYaml('typed-then-broken.yml', yaml)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('label')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): markdown's own
    // `attributes.value` was never validated at all — a form with a valid
    // input field alongside a markdown block missing it used to come back
    // githubValid: true (the empty-string fallback made it look like a
    // normal, usable field), even though GitHub itself rejects a form
    // missing this. Wrongly counted as local .github-inheritance coverage.
    it('is genuinely invalid when a markdown field is missing its required value', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: markdown\n    attributes: {}\n  - type: input\n    id: contact\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('value')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub
    // documents this as its own validation error, "Body[i]: `x` is not a
    // permitted attribute" — an unrecognized key inside a field's
    // `attributes:` block invalidates the whole form. This parser read
    // only the attributes it knew about and silently ignored anything
    // extra, which could let a malformed template still count as usable.
    it('is genuinely invalid when a field has an attribute key GitHub does not recognize', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: markdown\n    attributes:\n      x: "a random key!"\n      value: Hi\n  - type: input\n    id: contact\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('x')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): a sibling rule
    // to the attribute-key check above, one level shallower — GitHub
    // documents "Body[i]: `x` is not a permitted key" for an unexpected
    // key at the SAME indentation level as `type` and `attributes`
    // (confirmed directly against GitHub's own example: `x: woof` sitting
    // beside `type: markdown`), not nested inside `attributes:`.
    it('is genuinely invalid when a field has an unexpected key at the same level as type', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: markdown\n    x: woof\n    attributes:\n      value: Hi\n  - type: input\n    id: contact\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('x')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): two fields
    // explicitly declaring the same id used to both parse successfully,
    // each keeping its own `fieldId = explicitFieldId` — generateFieldId's
    // own collision check never runs for an explicit id at all. Since both
    // the dialog and the hub key answers by id, the second field's answer
    // would silently overwrite the first's, letting one value satisfy two
    // different required fields. GitHub itself rejects a form with
    // duplicate ids outright.
    it('is genuinely invalid when two fields declare the same explicit id', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: contact\n    attributes:\n      label: Email\n  - type: input\n    id: contact\n    attributes:\n      label: Phone'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('contact')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // form-schema syntax table restricts an explicit `id` to "alpha-numeric
    // characters, `-`, and `_`" — a stricter set than this parser (or the
    // dialog) ever checked. An id with a space or other punctuation is
    // itself malformed, a form GitHub's own chooser would reject outright,
    // not merely a valid-but-unsupported one.
    it('is genuinely invalid when an explicit id uses a character outside letters, numbers, - and _', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: "my id!"\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('my id!')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): an unquoted
    // `id: true` parses as a Boolean. The previous form checked the
    // character set only on `asString`'s result, which silently returns
    // undefined for a non-string — treating a Boolean id as "no explicit
    // id declared" (auto-generates one) instead of rejecting the template,
    // the one remaining field in this loop checked on truthiness rather
    // than presence.
    it('is genuinely invalid when an explicit id parses as a YAML boolean', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: true\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): an unquoted
    // `id: Yes` parses as the string "Yes" here, and even passes the
    // character-set check above (pure letters) — but GitHub's own
    // backend reads it as a Boolean, failing GitHub's "id must be a
    // string" requirement, the same gap already fixed for every other
    // String-typed scalar in this file.
    it('is genuinely invalid when an explicit id is an unquoted Boolean word', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: Yes\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): `id: ""` is
    // an empty string, falsy in JS — the previous `if (explicitId)`
    // check treated that as "no explicit id present" and let the field
    // silently auto-generate one from its label instead of rejecting a
    // template GitHub's own chooser would never have offered (GitHub's
    // own "key must be a string" rule already applies the blank-is-
    // invalid treatment to every other String-typed key in this file).
    it('is genuinely invalid when an explicit id is an empty string', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: ""\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // per-type attribute tables ("Syntax for GitHub's form schema") type
    // `description`/`placeholder`/`value`/`render` as String, same as
    // `label` — each subject to the identical wrong-type, blank-when-
    // present, and unquoted-GitHub-boolean-word gaps already fixed for
    // `label`/`title`/`id`, just not yet checked for these four keys.
    it('is genuinely invalid when a field description is an unquoted GitHub-boolean word', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n      description: Yes'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('is genuinely invalid when a field placeholder parses as a YAML boolean', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n      placeholder: true'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('is genuinely invalid when a field value is only whitespace', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: textarea\n    attributes:\n      label: Contact\n      value: "   "'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('is genuinely invalid when a textarea render parses as a YAML boolean', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: textarea\n    attributes:\n      label: Contact\n      render: false'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('allows ordinary string description/placeholder/value/render, and omitting them entirely', () => {
        const withAll = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: textarea\n    attributes:\n      label: Contact\n      description: Tell us more\n      placeholder: e.g. a stack trace\n      value: "default text"\n      render: bash'
        )
        expect(withAll.kind).toBe('form')
        const withNone = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact'
        )
        expect(withNone.kind).toBe('form')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): the previous
    // round's fix only covered input/textarea's richer attribute set.
    // dropdown/checkboxes also type `description` as String on GitHub's
    // own per-type attribute tables, confirmed directly — a gap the
    // review's own cited URL fragment (#attributes-for-dropdown) pointed
    // straight at.
    it('is genuinely invalid when a dropdown description parses as a YAML boolean', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    attributes:\n      label: Pie?\n      description: false\n      options:\n        - Steak\n        - Fish'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('is genuinely invalid when a checkboxes description parses as a YAML boolean', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: checkboxes\n    attributes:\n      label: Confirm\n      description: true\n      options:\n        - label: I agree'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): markdown's own
    // `value` attribute used a bespoke `!value` check that only caught
    // "missing" and a literal Boolean — not a whitespace-only value or an
    // unquoted GitHub-boolean word, the two gaps every other String
    // attribute in this file got fixed for.
    it('is genuinely invalid when a markdown value is only whitespace', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: markdown\n    attributes:\n      value: "   "\n  - type: input\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('is genuinely invalid when a markdown value is an unquoted GitHub-boolean word', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: markdown\n    attributes:\n      value: Yes\n  - type: input\n    attributes:\n      label: Contact'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('allows an ordinary string dropdown/checkboxes description, and omitting it entirely', () => {
        const dropdownWithDescription = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    attributes:\n      label: Pie?\n      description: Pick one\n      options:\n        - Steak\n        - Fish'
        )
        expect(dropdownWithDescription.kind).toBe('form')
        const checkboxesWithoutDescription = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: checkboxes\n    attributes:\n      label: Confirm\n      options:\n        - label: I agree'
        )
        expect(checkboxesWithoutDescription.kind).toBe('form')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): a dropdown's
    // own choices were never checked for duplicates — only an empty
    // options list was rejected. GitHub requires a dropdown's choices to
    // be distinct.
    it('is genuinely invalid when a dropdown field has duplicate options', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: severity\n    attributes:\n      label: Severity\n      options:\n        - Low\n        - High\n        - Low'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('Severity')
    })

    // Regression (Meta review, tiann/hapi#2147, follow-up): GitHub
    // documents this as its own validation error — an unquoted option
    // like `true`/`false` parses as a YAML Boolean, not a string, and the
    // old `asStringArray(attrs.options)` call silently filtered it out of
    // the array instead of rejecting the template. A two-option dropdown
    // with one Boolean-coerced option used to quietly become a
    // one-option dropdown that still passed every check below.
    it('is genuinely invalid when a dropdown option parses as a YAML boolean', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - true'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): this
    // codebase's own `yaml` dependency only coerces literal `true`/
    // `false` to a non-string — it leaves GitHub's own cited example,
    // bare `Yes`, as a plain string, identical to a legitimately quoted
    // `"Yes"`. GitHub's own backend parser coerces `yes`/`no`/`on`/`off`
    // too (any case), so this parser has to read the CST's quote style
    // to tell the two apart, not just the already-resolved JS value.
    it('is genuinely invalid when a dropdown option is an unquoted GitHub-boolean word this parser\'s own yaml library leaves as a string', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - Yes'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // A quoted "Yes" is exactly what GitHub's own docs say fixes the
    // error above — must not be caught by the same check.
    it('allows a dropdown option that is a quoted GitHub-boolean word', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - "Yes"'
        )
        expect(template.kind).toBe('form')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): a YAML ALIAS
    // (`*flag`) to an anchor written as an unquoted `yes` has no `.type`
    // of its own at all in the CST — the old `node?.type === 'PLAIN'`
    // check treated that as "not plain, so safe," but GitHub's own
    // backend (a standards-compliant YAML parser) resolves the alias to
    // the exact same unquoted scalar before applying its Boolean-
    // coercion rule, same as if it had been written there directly.
    it('is genuinely invalid when a dropdown option is a YAML alias to an unquoted Boolean-word anchor', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      required: &flag yes\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - *flag'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Safety check on the same fix: a BLOCK_LITERAL/BLOCK_FOLDED scalar
    // (`|`/`>`) is never Boolean-coerced by any standards-compliant YAML
    // parser regardless of content — the inverted "not explicitly
    // quoted" check must not treat one as unquoted-and-risky just
    // because it isn't QUOTE_SINGLE/QUOTE_DOUBLE either.
    it('does not falsely reject a block-literal dropdown option whose content is a Boolean word', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - |-\n          Yes'
        )
        expect(template.kind).toBe('form')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): the WHOLE
    // `options:` sequence can itself be a YAML alias (`options: *opts`),
    // not just one item within a literal array — that outer alias node
    // has no `.items` of its own either, so the per-item check used to
    // silently no-op for the entire aliased dropdown. Anchored on a
    // top-level `labels:` array (never per-item Boolean-checked on its
    // own) rather than a second dropdown's `options:`, so a prior round's
    // per-item check on the anchor-defining field can't catch this first
    // and mask whether the alias-resolution fix itself actually fires.
    it('is genuinely invalid when a dropdown\'s whole options array is a YAML alias containing an unquoted Boolean word', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nlabels: &opts\n  - Steak\n  - Yes\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options: *opts'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Safety check proving the resolve-based fix is MORE precise than
    // the "any alias is automatically at risk" approximation it
    // replaced: an alias to a QUOTED anchor is safe (the anchor's own
    // quoting survives resolution), and must not be rejected just
    // because it's an alias at all.
    it('allows a dropdown option that is a YAML alias to a quoted Boolean-word anchor', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: &flag "Yes"\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - *flag'
        )
        expect(template.kind).toBe('form')
    })

    // Same mechanism, applied to the field label itself rather than a
    // dropdown option (bot review, tiann/hapi#2147, follow-up) — an
    // unquoted `label: Yes` is a plain string to this parser's own `yaml`
    // dependency but a Boolean to GitHub's backend, which requires every
    // label to be a string and rejects the whole form over it.
    it('is genuinely invalid when a field label is an unquoted GitHub-boolean word', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: confirm\n    attributes:\n      label: Yes'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('allows a field label that is a quoted GitHub-boolean word', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: confirm\n    attributes:\n      label: "Yes"'
        )
        expect(template.kind).toBe('form')
    })

    it('allows an ordinary field label that merely contains a GitHub-boolean word as a substring', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    id: confirm\n    attributes:\n      label: Yesterday\'s date'
        )
        expect(template.kind).toBe('form')
    })

    // Regression (Meta review, tiann/hapi#2147, follow-up): "None" is a
    // reserved word GitHub auto-populates as the non-choice option on an
    // optional dropdown — GitHub's own documented example rejects a
    // dropdown that declares it explicitly.
    it('is genuinely invalid when a dropdown declares the reserved option "None"', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - None'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('None')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): the "None"
    // reservation above is case-insensitive on GitHub's real chooser —
    // reports against two real repos (akurganow/sound-to-patch#164,
    // skylands-ai/skylands#72) show it rejecting lowercase "none" the
    // same as "None". An exact-case check previously let this through,
    // which would have wrongly counted a repo's only local form as valid
    // .github-inheritance coverage.
    it('is genuinely invalid when a dropdown declares the reserved option "none" in lowercase', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - none'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('None')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // form-schema syntax table states this as part of `default`'s own
    // description — "When a default option is specified, you cannot
    // include 'None' or 'n/a' as options." Unlike "None", this is
    // conditional on a default being declared at all.
    it('is genuinely invalid when a dropdown combines a default with "n/a"', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - n/a\n      default: 0'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Without a default, "n/a" is just an ordinary option label — the
    // restriction is specifically about combining it with a default.
    it('allows a dropdown with "n/a" as an option when there is no default', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - n/a'
        )
        expect(template.kind).toBe('form')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // per-type attribute table types `default` as Integer, the one
    // non-string attribute in this file's silent-acceptance family. The
    // bare `typeof === 'number'` ternary already in place silently
    // dropped a Boolean-coerced `default: false` as "no default
    // declared" instead of rejecting the template.
    it('is genuinely invalid when a dropdown default parses as a YAML boolean', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - Fish\n      default: false'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    // Regression (bot review, tiann/hapi#2147, follow-up, same key one
    // level more specific): `typeof === 'number'` alone still accepted a
    // fractional value — a number, but not a valid index into the
    // options array, and not what GitHub's own Integer-typed schema
    // declares.
    it('is genuinely invalid when a dropdown default is a fractional number', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - Fish\n      default: 0.5'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('allows an ordinary integer dropdown default, and omitting it entirely', () => {
        const withDefault = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - Fish\n      default: 1'
        )
        expect(withDefault.kind).toBe('form')
        const withoutDefault = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: dropdown\n    id: pie\n    attributes:\n      label: Pie?\n      options:\n        - Steak\n        - Fish'
        )
        expect(withoutDefault.kind).toBe('form')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): GitHub's own
    // element-keys table types `validations` as Map. `asRecord` alone
    // silently coerces a non-object value to `{}` — treating a scalar
    // `validations` as "no validations declared" instead of rejecting
    // the template, the one key in this gap's family that's a sibling
    // (nested object) type rather than String/Integer/Boolean.
    it('is genuinely invalid when validations is a scalar instead of a map', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations: "yes"'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })

    it('is genuinely invalid when validations is an array or null instead of a map', () => {
        const withArray = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      - required'
        )
        expect(withArray.kind).toBe('unsupported')
        const withNull = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations: null'
        )
        expect(withNull.kind).toBe('unsupported')
    })

    it('allows an ordinary validations map, and omitting it entirely', () => {
        const withValidations = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact\n    validations:\n      required: true'
        )
        expect(withValidations.kind).toBe('form')
        const withoutValidations = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Contact'
        )
        expect(withoutValidations.kind).toBe('form')
    })

    // Regression (Meta review, tiann/hapi#2147, follow-up): checkboxes'
    // own option labels were never checked for duplicates either — the
    // direct structural sibling of the dropdown-options check above.
    // GitHub requires checkbox option labels to be distinct too.
    it('is genuinely invalid when a checkboxes field has duplicate option labels', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: checkboxes\n    id: terms\n    attributes:\n      label: Terms\n      options:\n        - label: I agree\n        - label: I agree'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
        expect(template.reason).toContain('Terms')
    })

    // Regression (bot review, tiann/hapi#2147, follow-up): a checkbox
    // option's own `label` has the identical unquoted-Boolean-word gap
    // already fixed for dropdown options and field labels — `label: Yes`
    // parses as text here but GitHub's own backend reads it as a Boolean.
    it('is genuinely invalid when a checkboxes option label is an unquoted Boolean word', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: checkboxes\n    id: terms\n    attributes:\n      label: Terms\n      options:\n        - label: Yes'
        )
        expect(template.kind).toBe('unsupported')
        expect(template.kind === 'unsupported' && template.githubValid).toBe(false)
    })

    // Regression (Meta review, tiann/hapi#2147, follow-up): GitHub's own
    // docs state the "Checkboxes must have unique labels" rule is
    // broader than within-one-field — a checkbox option's label must be
    // unique among its peers AND among other input types, confirmed
    // directly via GitHub's own example (a checkbox option labelled
    // "Name" against an unrelated textarea also labelled "Name" is
    // rejected). Checkbox options can never carry their own `id`, so
    // there's no escape hatch the way two top-level fields have.
    it('is genuinely invalid when a checkbox option\'s label collides with an unrelated field\'s label', () => {
        const template = parseIssueFormYaml(
            'x.yml',
            'name: Bug\ndescription: Bug\nbody:\n  - type: textarea\n    attributes:\n      label: Name\n  - type: checkboxes\n    id: opts\n    attributes:\n      label: Options\n      options:\n        - label: Name'
        )
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.githubValid).toBe(false)
    })
})

describe('parseLegacyIssueTemplate', () => {
    it('splits frontmatter from body and supports comma-separated labels/assignees', () => {
        const markdown = `---
name: Feature request
about: Suggest a new feature
title: "[Feature] "
labels: enhancement, needs-triage
assignees: octocat, hubot
---
**Is your feature request related to a problem?**

A clear description.
`
        const template = parseLegacyIssueTemplate('feature_request.md', markdown)
        expect(template.kind).toBe('legacy')
        if (template.kind !== 'legacy') return
        expect(template.name).toBe('Feature request')
        expect(template.description).toBe('Suggest a new feature')
        expect(template.titlePrefix).toBe('[Feature] ')
        expect(template.labels).toEqual(['enhancement', 'needs-triage'])
        expect(template.assignees).toEqual(['octocat', 'hubot'])
        expect(template.body).toContain('Is your feature request related to a problem?')
        expect(template.body).not.toContain('---')
    })

    it('supports a YAML-list form of labels/assignees too', () => {
        const markdown = `---
name: Bug
labels:
  - bug
assignees:
  - octocat
---
Body text.
`
        const template = parseLegacyIssueTemplate('bug.md', markdown)
        if (template.kind !== 'legacy') throw new Error('expected legacy')
        expect(template.labels).toEqual(['bug'])
        expect(template.assignees).toEqual(['octocat'])
    })

    it('treats a file with no frontmatter as a plain body with no metadata', () => {
        const template = parseLegacyIssueTemplate('plain.md', 'Just some text, no frontmatter.')
        if (template.kind !== 'legacy') throw new Error('expected legacy')
        expect(template.name).toBe('plain.md')
        expect(template.body).toBe('Just some text, no frontmatter.')
        expect(template.labels).toEqual([])
    })

    // Regression (bot review, hapi#238): a declared `type:` used to be
    // silently dropped, filing an untyped issue despite the template's own
    // frontmatter. Mirrors the YAML form path's existing "fail loudly"
    // handling of the same unsupported feature.
    it('marks a template declaring an issue type as unsupported instead of silently dropping it', () => {
        const markdown = `---
name: Bug
type: Bug
---
Body text.
`
        const template = parseLegacyIssueTemplate('bug.md', markdown)
        expect(template.kind).toBe('unsupported')
        if (template.kind !== 'unsupported') return
        expect(template.reason).toContain('type')
    })
})

describe('hasRequiredLegacyTemplateFrontmatter', () => {
    it('accepts frontmatter with a name, even without about — about is a real-world convention, not a confirmed GitHub requirement', () => {
        expect(hasRequiredLegacyTemplateFrontmatter('---\nname: Bug\n---\nBody text')).toBe(true)
    })

    it('rejects a file with no frontmatter at all', () => {
        expect(hasRequiredLegacyTemplateFrontmatter('Just some ordinary notes, no frontmatter at all.')).toBe(false)
    })

    it('rejects frontmatter missing name', () => {
        expect(hasRequiredLegacyTemplateFrontmatter('---\nabout: Suggest a new feature\n---\nBody text')).toBe(false)
    })

    it('rejects malformed frontmatter', () => {
        expect(hasRequiredLegacyTemplateFrontmatter('---\n: : not yaml {{{\n---\nBody text')).toBe(false)
    })
})

describe('parseIssueTemplateConfig', () => {
    it('reads blank_issues_enabled: false', () => {
        expect(parseIssueTemplateConfig('blank_issues_enabled: false').blankIssuesEnabled).toBe(false)
    })

    it('defaults to allowed when the key is absent or the file is malformed', () => {
        expect(parseIssueTemplateConfig('contact_links: []').blankIssuesEnabled).toBe(true)
        expect(parseIssueTemplateConfig(': : not yaml {{{').blankIssuesEnabled).toBe(true)
    })

    // valid distinguishes "parsed, nothing relevant in it" from "did not
    // parse at all" (review finding, tiann/hapi#2147, follow-up) — the
    // fail-open blankIssuesEnabled default is right either way, but only
    // the former is a real local override for inheritance-eligibility purposes.
    it('reports valid: false only for a genuine parse failure, not an absent key', () => {
        expect(parseIssueTemplateConfig('contact_links: []').valid).toBe(true)
        expect(parseIssueTemplateConfig(': : not yaml {{{').valid).toBe(false)
    })

    // A scalar or sequence parses without throwing, so the try/catch alone
    // isn't enough (review finding, tiann/hapi#2147, follow-up) — asRecord
    // silently coerces either into {}, which would otherwise read as "an
    // empty-but-valid config."
    it('reports valid: false for a syntactically valid scalar or sequence, not just a parse failure', () => {
        expect(parseIssueTemplateConfig('true').valid).toBe(false)
        expect(parseIssueTemplateConfig('- a\n- b\n').valid).toBe(false)
    })

    // A genuinely empty mapping (`{}`, zero keys) is NOT a GitHub-recognized
    // local override either (review finding, tiann/hapi#2147, follow-up),
    // independently confirmed live against real GitHub: an org `.github`
    // repo declaring a marker `contact_links` entry, and a target repo
    // whose ONLY local file is `config.yml: {}` — the target's resolved
    // `contactLinks` still returned the owner's marker, re-queried after a
    // delay to rule out GraphQL propagation lag. GitHub takes an empty
    // config.yml the same as no config.yml at all, not as "an override with
    // nothing in it." `contact_links: []` (one real key, an empty array
    // value) is a different, already-covered case — a declared key still
    // counts, even if its value is empty.
    it('reports valid: false for an empty mapping, not just an absent key', () => {
        expect(parseIssueTemplateConfig('{}').valid).toBe(false)
    })
})

// Regression (bot review, hapi#238, follow-up): templateId alone only
// proves a template still exists, not that its content hasn't changed.
describe('template revision', () => {
    it('stays stable for identical content and changes when the form content changes', () => {
        const yaml = 'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Hi\n'
        const editedYaml = 'name: Bug\ndescription: Bug\nbody:\n  - type: input\n    attributes:\n      label: Hi (edited)\n'
        const first = parseIssueFormYaml('bug.yml', yaml)
        const same = parseIssueFormYaml('bug.yml', yaml)
        const edited = parseIssueFormYaml('bug.yml', editedYaml)
        if (first.kind !== 'form' || same.kind !== 'form' || edited.kind !== 'form') throw new Error('expected form')
        expect(same.revision).toBe(first.revision)
        expect(edited.revision).not.toBe(first.revision)
    })

    it('stays stable for identical content and changes when the legacy template content changes', () => {
        const markdown = '---\nname: Bug\n---\nOriginal body.\n'
        const edited = '---\nname: Bug\n---\nEdited body.\n'
        const first = parseLegacyIssueTemplate('bug.md', markdown)
        const same = parseLegacyIssueTemplate('bug.md', markdown)
        const changed = parseLegacyIssueTemplate('bug.md', edited)
        if (first.kind !== 'legacy' || same.kind !== 'legacy' || changed.kind !== 'legacy') throw new Error('expected legacy')
        expect(same.revision).toBe(first.revision)
        expect(changed.revision).not.toBe(first.revision)
    })
})
