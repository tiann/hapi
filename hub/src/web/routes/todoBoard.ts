import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Hono } from 'hono'
import {
    AddBoardRequestSchema,
    BoardItemAssigneesRequestSchema,
    BoardItemCloseRequestSchema,
    BoardItemCommentRequestSchema,
    BoardItemEditRequestSchema,
    BoardItemReopenRequestSchema,
    BoardItemStatusRequestSchema,
    CreateBoardItemRequestSchema,
    type AssignableUsersResponse,
    type BoardAssignableUser,
    type BoardItem,
    type BoardItemComment,
    type BoardItemCommentsResponse,
    type BoardItemsResponse,
    type BoardsResponse,
    type CreateBoardItemResponse,
    formatIssueBody,
    type GetIssueTemplatesResponse,
    isUsableIssueTemplate,
    type IssueTemplate,
    validateIssueFormAnswers
} from '@hapi/protocol'
import { GithubRepoSlugSchema } from '@hapi/protocol/schemas'
import type { WebAppEnv } from '../middleware/auth'
import { getSettingsFile, readSettingsOrThrow, updateSettings, type StoredTodoBoard } from '../../config/settings'
import { hasRequiredLegacyTemplateFrontmatter, parseIssueFormYaml, parseIssueTemplateConfig, parseLegacyIssueTemplate } from './issueTemplateParser'
import { signBoardItemRecoveryToken, verifyBoardItemRecoveryToken } from '../authTokens'

/**
 * First shippable slice of the board view (hapi#235): GitHub Projects
 * v2 boards, read via the host's already-authenticated `gh` CLI. No
 * multi-identity auth, caching, or pagination beyond a single page of items
 * — that's the full data-layer issue (#234).
 *
 * Boards are config (env + user-added, persisted in settings.json), never a
 * hardcoded constant — a real personal board was hardcoded here earlier and
 * caught before it shipped (see hapi#235 discussion). There is no shipped
 * default owner/project at all: HAPI_BOARD_OWNER and HAPI_BOARD_NUMBER must
 * both be set together before an env-seeded board exists, and a genuinely
 * empty board list is a real, intentional state (operator decision,
 * hapi#238) — it used to be impossible to tell "nothing configured" from
 * "the hardcoded demo," so a fresh install with no `gh` auth at all would
 * silently load a demo board and then 502 on its items fetch with a raw
 * `gh api graphql failed` error. GET /todo-boards now genuinely returns `[]`
 * when nothing is configured, and the frontend shows a static explainer
 * instead of ever attempting that fetch. See `loadBoards`/`updateBoards`
 * below — every settings.json reader/writer for `todoBoards` must go through
 * them, not reimplement the env-seed-or-empty fallback inline.
 *
 * Known landmine for the next person touching this file: every board added
 * via POST /todo-boards (and the env-configured board) hardcodes
 * `statusFieldName: 'Status'` — a board whose status field is actually named
 * something else ("Stage", "Workflow Status") will silently come back with
 * an empty `statusOrder` and every item dumped in the "no status" bucket, no
 * error surfaced anywhere. Per-board status-field customization is explicit
 * out-of-scope for this slice (#234), but it's worth knowing before
 * debugging a "board looks broken" report.
 */
const DEFAULT_BOARD_HOST = 'github.com'
const DEFAULT_STATUS_FIELD_NAME = 'Status'
const DEFAULT_DONE_VALUES = ['Done']

// Percent-encode each component before joining: host/ownerLogin come from a
// loosely-validated URL regex (parseProjectUrl), so without encoding, a
// malformed/copy-pasted URL containing a literal "::" could make two
// genuinely different boards collide on the same id (e.g. host
// "github.com::evil" + owner "foo" vs. host "github.com" + owner
// "evil::foo" both naively join to "github.com::evil::foo::1").
//
// Lowercased before joining — GitHub hostnames and owner logins are
// case-insensitive, so adding the same project twice with different casing
// (e.g. `orgs/Acme/projects/1` after `orgs/acme/projects/1`) must resolve to
// the same id for the idempotent-add check below to actually work, instead
// of silently persisting a second board that issues identical GraphQL
// requests (Codex review). `StoredTodoBoard.host`/`ownerLogin` themselves
// keep whatever casing the caller used — only the opaque id is normalized,
// never shown to the operator.
//
// `viewNumber` only appends when present, keeping the plain-project id
// format (`host::owner::number`) byte-for-byte stable for every
// already-stored board — the view-scoped id (`host::owner::number::view::n`)
// is a distinct, longer id so the same project and a filtered view onto it
// can both be stored as separate boards without colliding.
export function makeBoardId(host: string, ownerLogin: string, projectNumber: number, viewNumber?: number): string {
    const parts = [host.toLowerCase(), ownerLogin.toLowerCase(), String(projectNumber)]
    if (viewNumber !== undefined) {
        parts.push('view', String(viewNumber))
    }
    return parts.map(encodeURIComponent).join('::')
}

// GraphQL's Int is a non-fractional signed 32-bit value — a project number
// outside that range always 404s against `$number: Int!`, so reject it here
// instead of advertising a board that can never load.
const MAX_GRAPHQL_INT = 2_147_483_647
function isValidProjectNumber(value: number): boolean {
    return Number.isInteger(value) && value > 0 && value <= MAX_GRAPHQL_INT
}

// Builds the env-seeded board, or null if the operator hasn't actually
// configured one. HAPI_BOARD_OWNER and a valid HAPI_BOARD_NUMBER must both be
// present together — these two fields are what identify *whose* board this
// is, so unlike host/statusFieldName/doneValues (which have safe, generic
// defaults below) they must never individually fall back to someone else's
// project. Setting only HAPI_BOARD_DONE_VALUES (say) to tweak one field, or
// mistyping HAPI_BOARD_NUMBER, must read as "not configured," never as "load
// whichever owner/project happened to be hardcoded here" (hapi#238: a real
// personal board was previously the hardcoded fallback for exactly this
// case — see the module doc comment above).
function readEnvBoardConfig(): StoredTodoBoard | null {
    const ownerLogin = process.env.HAPI_BOARD_OWNER?.trim()
    const numberRaw = process.env.HAPI_BOARD_NUMBER?.trim()
    const parsedNumber = numberRaw ? Number(numberRaw) : NaN
    if (!ownerLogin || !isValidProjectNumber(parsedNumber)) {
        return null
    }
    const host = process.env.HAPI_BOARD_HOST?.trim() || DEFAULT_BOARD_HOST
    const projectNumber = parsedNumber
    const statusFieldName = process.env.HAPI_BOARD_STATUS_FIELD?.trim() || DEFAULT_STATUS_FIELD_NAME
    const doneValuesRaw = process.env.HAPI_BOARD_DONE_VALUES?.trim()
    const doneValues = doneValuesRaw
        ? doneValuesRaw.split(',').map(value => value.trim()).filter(Boolean)
        : DEFAULT_DONE_VALUES
    const label = process.env.HAPI_BOARD_LABEL?.trim() || `${ownerLogin}/${projectNumber}`

    return {
        id: makeBoardId(host, ownerLogin, projectNumber),
        label,
        host,
        ownerLogin,
        projectNumber,
        statusFieldName,
        doneValues
    }
}

/**
 * Stored list is the source of truth once non-empty; otherwise fall back to
 * the env-configured board if HAPI_BOARD_OWNER + HAPI_BOARD_NUMBER are both
 * actually set, or genuinely empty otherwise — never persisted until the
 * operator explicitly adds a board. A truly empty list is a real,
 * intentional state now (operator decision, hapi#238): the frontend shows a
 * static explainer instead of ever hitting the items endpoint for a board
 * nobody configured, which used to always exist as a hardcoded demo default.
 *
 * Deliberate consequence, not a bug: env vars are a one-time *seed*, not an
 * ongoing config source. The moment any board is added (the entire point of
 * this feature), the then-current env-derived default is snapshotted into
 * settings.json as a plain stored board — further changes to
 * HAPI_BOARD_* env vars afterward have zero effect on it (or on any
 * newly-added board, which always gets the hardcoded 'Status'/['Done']
 * defaults, not live env values either). The only way back to env-driven
 * behavior is deleting every stored board down to zero. This matches the
 * explicit design intent ("the env-var default becomes the zero-config
 * seed/fallback, not the only board") but is worth stating plainly here
 * since it's easy to assume env vars stay authoritative after a restart —
 * they don't, once settings.json has any todoBoards entry.
 */
async function loadBoards(dataDir: string): Promise<StoredTodoBoard[]> {
    const settings = await readSettingsOrThrow(getSettingsFile(dataDir))
    if (settings.todoBoards && settings.todoBoards.length > 0) {
        return settings.todoBoards
    }
    const envBoard = readEnvBoardConfig()
    return envBoard ? [envBoard] : []
}

/**
 * Single choke point for every settings.json write to `todoBoards`.
 * `mutate` receives the current list (stored, or the env-derived seed if one
 * is actually configured, or genuinely empty otherwise) and returns the
 * next list; if `mutate` returns the same array reference back (no-op, e.g.
 * deleting an id that was never there), the write is skipped entirely —
 * mirrors POST's existing idempotent-add behavior. Removing the last stored
 * board now genuinely empties the list (operator decision, hapi#238) rather
 * than re-seeding the hardcoded demo default — falls back to the env seed
 * only if one is actually configured, same as loadBoards().
 */
async function updateBoards(
    dataDir: string,
    mutate: (current: StoredTodoBoard[]) => StoredTodoBoard[]
): Promise<StoredTodoBoard[]> {
    const envBoard = readEnvBoardConfig()
    const envSeed = envBoard ? [envBoard] : []
    return updateSettings(getSettingsFile(dataDir), (current) => {
        const existing = current.todoBoards && current.todoBoards.length > 0 ? current.todoBoards : envSeed
        const next = mutate(existing)
        if (next === existing) {
            return { settings: current, result: existing, write: false }
        }
        const finalBoards = next.length > 0 ? next : envSeed
        return { settings: { ...current, todoBoards: finalBoards }, result: finalBoards }
    })
}

const GH_TIMEOUT_MS = 15_000

// Shared by Issue and PullRequest — everything the detail pane needs besides
// status (handled separately via fieldValueByName) and the project's other
// custom fields (handled generically via fieldValues below). DraftIssue has
// none of these — it's a title-only card with no linked Issue/PR, so it also
// has no author/assignees/labels/milestone/close-reopen-comment support.
//
// labels is first: 100, not 20 (Codex review, hapi#238): same class of bug
// as fieldValues below — an issue/PR with more than 20 labels silently
// truncated the list with no indication anything was missing, and mapItems
// presents whatever comes back as the complete array.
const ISSUE_OR_PR_FIELDS = `
  title number url state updatedAt createdAt closedAt body
  repository { nameWithOwner }
  author { login avatarUrl }
  assignees(first: 10) { nodes { login avatarUrl } }
  labels(first: 100) { nodes { name color } }
  milestone { title dueOn }`

// fieldValues is first: 100, not 20 (Codex review, hapi#238): every built-in
// field (Assignees, Labels, Milestone, Repository, Reviewers, Linked Pull
// Requests, ...) occupies a slot in this connection alongside custom ones,
// even though only single-select/text/number/date fields are actually
// selected below — an item with 20+ total fields silently dropped its later
// custom fields from the detail pane with no indication anything was
// missing. True pagination of this per-item connection would need a
// per-item follow-up query and isn't worth it at this scale (contrast with
// the top-level `items` connection itself, which does paginate — see
// fetchAllProjectItems below).
const ITEM_FIELDS = `
  id
  content {
    __typename
    ... on Issue { ${ISSUE_OR_PR_FIELDS} }
    ... on PullRequest { ${ISSUE_OR_PR_FIELDS} }
    ... on DraftIssue { title updatedAt body }
  }
  fieldValueByName(name: $statusField) {
    ... on ProjectV2ItemFieldSingleSelectValue { name }
  }
  fieldValues(first: 100) {
    nodes {
      __typename
      ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldTextValue { text field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldNumberValue { number field { ... on ProjectV2FieldCommon { name } } }
      ... on ProjectV2ItemFieldDateValue { date field { ... on ProjectV2FieldCommon { name } } }
    }
  }`

// Exported for test visibility only (hapi#238 Gavin ruling: "every status
// shown" was never a stated requirement, but the guarantee itself should be
// locked in with a test, not just true by inspection of this literal — the
// response-mapping tests below prove items of every status survive, but
// nothing previously asserted the *request* HAPI sends for an unfiltered
// board carries no status/item predicate at all).
export const PROJECT_QUERY = `
query($login: String!, $number: Int!, $statusField: String!, $after: String) {
  repositoryOwner(login: $login) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        title
        field(name: $statusField) {
          ... on ProjectV2SingleSelectField {
            options { name }
          }
        }
        items(first: 100, after: $after) {
          nodes { ${ITEM_FIELDS} }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}`

// Same as PROJECT_QUERY plus `items(query: $itemsFilter)` — GitHub's own
// Projects filter-bar syntax, the same string a ProjectV2View's `filter`
// field stores. Named `$itemsFilter`, not `$query`: `gh api graphql` reads
// `-f query=<document>` to mean the GraphQL document itself, so a second
// `-f query=<value>` for a same-named GraphQL *variable* collides at the gh
// CLI layer ("unexpected override existing field under \"query\""), not the
// GraphQL server — confirmed by hand against a live view before landing this.
//
// A separate query from PROJECT_QUERY (not PROJECT_QUERY with an
// always-nullable filter variable) on purpose: the `query` argument on
// `items` is a newer addition (per `gh project item-list --help`,
// "supported by github.com and GHES 3.20+") — embedding it unconditionally
// would risk breaking the existing, much more common no-view board read on
// an older GHES host that doesn't recognize the argument at all, even when
// the variable is passed as null. Only used when a view is actually
// configured, so the new argument's host requirement is scoped to the new
// capability, not the existing one.
export const PROJECT_QUERY_FILTERED = `
query($login: String!, $number: Int!, $statusField: String!, $itemsFilter: String, $after: String) {
  repositoryOwner(login: $login) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        title
        field(name: $statusField) {
          ... on ProjectV2SingleSelectField {
            options { name }
          }
        }
        items(first: 100, query: $itemsFilter, after: $after) {
          nodes { ${ITEM_FIELDS} }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
}`

// Deliberately lighter than PROJECT_QUERY: adding a board only needs to
// confirm it resolves and get a display label, not pull every item (and
// every item's full markdown body) just to throw the response away.
const PROJECT_TITLE_QUERY = `
query($login: String!, $number: Int!) {
  repositoryOwner(login: $login) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        title
      }
    }
  }
}`

// Resolves a saved view's name + filter string. Used two ways: validating +
// labeling a board-add for a `/views/<n>` URL, and (via `runGhGraphql`)
// turning a view-scoped board's stored viewNumber into the `query` argument
// for PROJECT_QUERY's `items` field before every items fetch — the view's
// filter isn't cached, so editing it in GitHub's UI takes effect immediately
// here too, same as reloading the view on github.com would.
const PROJECT_VIEW_QUERY = `
query($login: String!, $number: Int!, $viewNumber: Int!) {
  repositoryOwner(login: $login) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        title
        view(number: $viewNumber) {
          name
          filter
        }
      }
    }
  }
}`

type GhFieldValueNode =
    | { __typename: 'ProjectV2ItemFieldSingleSelectValue'; name?: string; field?: { name?: string } | null }
    | { __typename: 'ProjectV2ItemFieldTextValue'; text?: string; field?: { name?: string } | null }
    | { __typename: 'ProjectV2ItemFieldNumberValue'; number?: number; field?: { name?: string } | null }
    | { __typename: 'ProjectV2ItemFieldDateValue'; date?: string; field?: { name?: string } | null }
    | { __typename: string; field?: { name?: string } | null }

type GhProjectV2Response = {
    data?: {
        repositoryOwner?: {
            projectV2?: {
                title?: string
                field?: { options?: Array<{ name: string }> } | null
                items?: {
                    // GitHub's ProjectV2ItemConnection declares `nodes` as
                    // `[ProjectV2Item]` — individual entries can be null
                    // (e.g. an item the viewer lost access to).
                    nodes?: Array<{
                        id: string
                        content: {
                            __typename: string
                            title?: string
                            number?: number
                            url?: string
                            state?: 'OPEN' | 'CLOSED' | 'MERGED'
                            updatedAt?: string
                            createdAt?: string
                            closedAt?: string | null
                            body?: string
                            repository?: { nameWithOwner: string }
                            author?: { login: string; avatarUrl: string } | null
                            assignees?: { nodes?: Array<{ login: string; avatarUrl: string } | null> }
                            labels?: { nodes?: Array<{ name: string; color: string } | null> }
                            milestone?: { title: string; dueOn: string | null } | null
                        } | null
                        fieldValueByName?: { name: string } | null
                        fieldValues?: {
                            nodes?: Array<GhFieldValueNode | null>
                        } | null
                    } | null>
                    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null
                } | null
            } | null
        } | null
    }
    errors?: Array<{ message: string }>
}

type GhProjectTitleResponse = {
    data?: {
        repositoryOwner?: {
            projectV2?: { title?: string } | null
        } | null
    }
    errors?: Array<{ message: string }>
}

type GhProjectViewResponse = {
    data?: {
        repositoryOwner?: {
            projectV2?: {
                title?: string
                view?: { name?: string; filter?: string | null } | null
            } | null
        } | null
    }
    errors?: Array<{ message: string }>
}

// `projectItems` isn't on a shared GraphQL interface — Issue and PullRequest
// each declare it independently (confirmed via introspection: neither
// `ProjectV2Owner` nor any interface both implement exposes it) — so the
// identical field selection has to be repeated across both inline fragments
// at the GraphQL level. Interpolating one JS constant into both keeps that
// duplication to a single source of truth at least. 100 (not GitHub's
// default page size) matches this file's own items(first: 100) convention;
// an issue/PR attached to more than 100 projects — implausible but not
// impossible for a heavily cross-referenced issue in a very large org —
// would still be missed with no pagination fallback.
const PROJECT_ITEMS_MEMBERSHIP_FIELDS = `projectItems(first: 100) {
        nodes { project { number owner { ... on User { login } ... on Organization { login } } } }
      }`

// A well-formed, same-host issue/pull URL isn't necessarily an item on THIS
// board's project — a GitHub Projects v2 project can span arbitrary repos on
// its host, so the only way to confirm membership is to ask GitHub directly:
// `resource(url:)` resolves the URL to its Issue/PullRequest node and lists
// every project it's attached to via `projectItems`. Matched by project
// number + owner login (not a cached node ID — boards don't store one).
const RESOURCE_PROJECT_MEMBERSHIP_QUERY = `
query($url: URI!) {
  resource(url: $url) {
    ... on Issue {
      ${PROJECT_ITEMS_MEMBERSHIP_FIELDS}
    }
    ... on PullRequest {
      ${PROJECT_ITEMS_MEMBERSHIP_FIELDS}
    }
  }
}`

type GhResourceProjectMembershipResponse = {
    data?: {
        resource?: {
            projectItems?: {
                nodes?: Array<{ project?: { number?: number; owner?: { login?: string } | null } | null } | null>
            } | null
        } | null
    }
    errors?: Array<{ message: string }>
}

type ProjectMembershipTarget = ProjectLookupTarget & { url: string }

async function runGhGraphqlProjectMembership(target: ProjectMembershipTarget): Promise<GhResourceProjectMembershipResponse> {
    const stdout = await execGhGraphql(target.host, RESOURCE_PROJECT_MEMBERSHIP_QUERY, { url: target.url })
    try {
        return JSON.parse(stdout) as GhResourceProjectMembershipResponse
    } catch {
        throw new Error('gh api graphql returned non-JSON output')
    }
}

function isMemberOfProject(response: GhResourceProjectMembershipResponse, ownerLogin: string, projectNumber: number): boolean {
    const nodes = response.data?.resource?.projectItems?.nodes ?? []
    return nodes.some(node =>
        node?.project?.number === projectNumber &&
        node.project.owner?.login?.toLowerCase() === ownerLogin.toLowerCase()
    )
}

// Verified by hand against the real GitHub API (`gh api graphql`): returns
// exactly the fields the existing read-only assignee display already uses
// (login + avatarUrl), plus name for a friendlier picker label — assignees
// are scoped to the item's own repo, not the board's project owner (a
// project can span multiple repos on its host), hence a dedicated query
// keyed by owner+repo rather than reusing the project-level queries above.
// `assignableUsers(query:)` filters server-side on login/name (confirmed by
// hand against the real API) — a repo with more than one page of assignable
// users has no way to reach anyone past the first `first: 50` otherwise, and
// the picker has no client-side pagination (Codex review). Passed through
// untouched when the caller doesn't supply a search term (execGhGraphql
// omits undefined variables entirely, so an empty query still returns the
// unfiltered list).
//
// Named `$assigneeSearch`, not `$query` — same collision PROJECT_QUERY's
// `$itemsFilter` was already named around: `gh api graphql` reads
// `-f query=<document>` to mean the GraphQL document itself, so a second
// `-f query=<value>` for a same-named GraphQL *variable* collides at the gh
// CLI layer ("unexpected override existing field under \"query\""), not the
// GraphQL server. Caught by hand running this exact query live before
// landing it (Codex review).
const ASSIGNABLE_USERS_QUERY = `
query($owner: String!, $repo: String!, $assigneeSearch: String) {
  repository(owner: $owner, name: $repo) {
    assignableUsers(first: 50, query: $assigneeSearch) {
      nodes { login avatarUrl name }
    }
  }
}`

type GhAssignableUsersResponse = {
    data?: {
        repository?: {
            assignableUsers?: {
                nodes?: Array<{ login: string; avatarUrl: string; name?: string | null } | null>
            } | null
        } | null
    }
    errors?: Array<{ message: string }>
}

type AssignableUsersTarget = { host: string; owner: string; repo: string; query?: string }

async function runGhGraphqlAssignableUsers(target: AssignableUsersTarget): Promise<GhAssignableUsersResponse> {
    const stdout = await execGhGraphql(target.host, ASSIGNABLE_USERS_QUERY, { owner: target.owner, repo: target.repo, assigneeSearch: target.query })
    try {
        return JSON.parse(stdout) as GhAssignableUsersResponse
    } catch {
        throw new Error('gh api graphql returned non-JSON output')
    }
}

function toAssignableUsers(response: GhAssignableUsersResponse): BoardAssignableUser[] {
    const nodes = response.data?.repository?.assignableUsers?.nodes ?? []
    return nodes
        .filter((node): node is { login: string; avatarUrl: string; name?: string | null } => node !== null)
        .map(node => ({ login: node.login, avatarUrl: node.avatarUrl, name: node.name ?? null }))
}

// GitHub's 2026-11-23 native issue-statuses public preview: "if a GitHub
// Project has a status value that matches an issue status, changing either
// status updates the other." `category.state` (OPEN/CLOSED) is read
// directly rather than hardcoding which category names are terminal — a
// repo can rename "Done" to anything it likes, but GitHub still reports the
// resulting category's own open/closed state, so matching on `state` stays
// correct across renames without a name allowlist to maintain.
const PLANNING_STATUSES_QUERY = `
query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    planningStatuses(first: 20) {
      nodes { name category { state } }
    }
  }
}`

type GhPlanningStatusesResponse = {
    data?: {
        repository?: {
            planningStatuses?: {
                nodes?: Array<{ name: string; category: { state: 'OPEN' | 'CLOSED' } } | null> | null
            } | null
        } | null
    }
    errors?: Array<{ message: string }>
}

type PlanningStatusesTarget = { host: string; owner: string; repo: string }

async function runGhGraphqlPlanningStatuses(target: PlanningStatusesTarget): Promise<GhPlanningStatusesResponse> {
    const stdout = await execGhGraphql(target.host, PLANNING_STATUSES_QUERY, { owner: target.owner, repo: target.repo })
    try {
        return JSON.parse(stdout) as GhPlanningStatusesResponse
    } catch {
        throw new Error('gh api graphql returned non-JSON output')
    }
}

// Confirmed live against heavygee/hapi-demo-board (2026-11-26): running the
// exact `gh project item-edit --field Status --value Done` setStatus already
// emits, against a project using GitHub's own default column names, closed
// the real OPEN issue immediately as a GitHub-side effect — no further HAPI
// action. The match is case-insensitive (confirmed live too: "In Progress"
// synced to native "In progress"), so this checks the same way rather than
// requiring exact-string agreement, which would miss the common case.
//
// Fails open on any lookup trouble (network, non-JSON, GraphQL error, a host
// too old to have this field) — same philosophy as
// checkGhVersionForStatusEdit above: an inability to check must not newly
// block a status write a working setup could already perform. The hazard
// this guards is new *information*, not a new permission model.
async function findClosingNativeStatusMatch(
    runGraphqlPlanningStatuses: (target: PlanningStatusesTarget) => GhPlanningStatusesResponse | Promise<GhPlanningStatusesResponse>,
    target: PlanningStatusesTarget,
    statusValue: string
): Promise<string | null> {
    let response: GhPlanningStatusesResponse
    try {
        response = await runGraphqlPlanningStatuses(target)
    } catch {
        return null
    }
    if (response.errors?.length) {
        return null
    }
    const nodes = response.data?.repository?.planningStatuses?.nodes
    if (!nodes) {
        return null
    }
    const match = nodes.find(node => node !== null && node.name.toLowerCase() === statusValue.toLowerCase())
    if (match && match.category.state === 'CLOSED') {
        return match.name
    }
    return null
}

// Same `resource(url:)` + Issue/PullRequest inline-fragment shape as
// RESOURCE_PROJECT_MEMBERSHIP_QUERY above, not a number-keyed
// `repository.issue(number:)`/`pullRequest(number:)` pair — verified by hand
// that the latter actually 502s here: asking GitHub for `pullRequest(number:)`
// on an issue number comes back as a top-level GraphQL error (not a null
// field), and `gh api graphql` treats any such error as a hard CLI failure,
// discarding the other field's valid data along with it. The polymorphic
// `resource(url:)` fragment doesn't have that problem — the fragment that
// doesn't match the node's actual type just resolves to nothing.
const ITEM_COMMENTS_QUERY = `
query($url: URI!, $after: String) {
  resource(url: $url) {
    ... on Issue {
      comments(first: 100, after: $after) {
        nodes { id author { login avatarUrl } authorAssociation body createdAt url isMinimized minimizedReason }
        pageInfo { hasNextPage endCursor }
      }
    }
    ... on PullRequest {
      comments(first: 100, after: $after) {
        nodes { id author { login avatarUrl } authorAssociation body createdAt url isMinimized minimizedReason }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`

type GhCommentNode = {
    id: string
    author?: { login: string; avatarUrl: string } | null
    authorAssociation: string
    body: string
    createdAt: string
    url: string
    isMinimized: boolean
    minimizedReason?: string | null
}

type GhCommentsConnection = {
    nodes?: Array<GhCommentNode | null>
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null
}

type GhItemCommentsResponse = {
    data?: {
        resource?: {
            comments?: GhCommentsConnection | null
        } | null
    }
    errors?: Array<{ message: string }>
}

type ItemCommentsTarget = { host: string; url: string }

// `comments(last: 100)` silently dropped every comment before the newest
// 100 on any issue/PR with a longer thread, with no truncation indicator
// anywhere in the response — an operator following a long-running thread
// could lose the earliest (often most load-bearing) context with no sign
// anything was missing (Codex review, hapi#238, ported from the fork).
// Pages forward from the oldest comment instead, same
// `first`/`after`/pageInfo shape as fetchAllProjectItems above, so nothing
// is silently dropped short of the same kind of pathological-size safety
// cap that function already has.
const MAX_COMMENT_PAGES = 10

export async function fetchAllItemComments(execPage: (after: string | undefined) => Promise<string>): Promise<GhItemCommentsResponse> {
    const firstStdout = await execPage(undefined)
    let response: GhItemCommentsResponse
    try {
        response = JSON.parse(firstStdout) as GhItemCommentsResponse
    } catch {
        throw new Error('gh api graphql returned non-JSON output')
    }

    const connection = response.data?.resource?.comments
    if (response.errors?.length || !connection) {
        return response
    }

    const allNodes = [...(connection.nodes ?? [])]
    let pageInfo = connection.pageInfo
    let pageCount = 1
    while (pageInfo?.hasNextPage && pageInfo.endCursor && pageCount < MAX_COMMENT_PAGES) {
        const stdout = await execPage(pageInfo.endCursor)
        let pageResponse: GhItemCommentsResponse
        try {
            pageResponse = JSON.parse(stdout) as GhItemCommentsResponse
        } catch {
            throw new Error('gh api graphql returned non-JSON output')
        }
        if (pageResponse.errors?.length) {
            return pageResponse
        }
        const pageConnection = pageResponse.data?.resource?.comments
        allNodes.push(...(pageConnection?.nodes ?? []))
        pageInfo = pageConnection?.pageInfo
        pageCount += 1
    }

    connection.nodes = allNodes
    return response
}

async function runGhGraphqlItemComments(target: ItemCommentsTarget): Promise<GhItemCommentsResponse> {
    return fetchAllItemComments(after => execGhGraphql(target.host, ITEM_COMMENTS_QUERY, { url: target.url, after }))
}

function toBoardItemComments(response: GhItemCommentsResponse): BoardItemComment[] {
    const nodes = response.data?.resource?.comments?.nodes ?? []
    return nodes
        .filter((node): node is GhCommentNode => node !== null)
        .map(node => ({
            id: node.id,
            author: node.author ? { login: node.author.login, avatarUrl: node.author.avatarUrl } : null,
            authorAssociation: node.authorAssociation,
            body: node.body,
            createdAt: node.createdAt,
            url: node.url,
            isMinimized: node.isMinimized,
            minimizedReason: node.minimizedReason ?? null
        }))
}

// `object(expression: "HEAD:<path>")` resolves to null (no error) when the
// path doesn't exist at all — a repo with zero issue templates reads
// identically to "directory not found," which is exactly the signal the
// "blank is the only option" case needs (hapi#238 "create a card" slice). A
// single GraphQL call fetches the directory listing *and* every file's
// content in one round trip (`... on Blob { text }`), rather than one `gh
// api repos/.../contents/<file>` REST call per template file — this repo has
// no existing "fetch arbitrary repo content" helper, so this is the first
// one, and it reuses execGhGraphql/GH_HOST the same way every other board
// query already does instead of introducing a second gh invocation style.
const ISSUE_TEMPLATE_DIR_QUERY = `
query($owner: String!, $repo: String!) {
  repositoryOwner(login: $owner) {
    __typename
  }
  repository(owner: $owner, name: $repo) {
    visibility
    isBlankIssuesEnabled
    issueTemplateDir: object(expression: "HEAD:.github/ISSUE_TEMPLATE") {
      ... on Tree {
        entries {
          name
          object { ... on Blob { text } }
        }
      }
    }
  }
}`

type GhRepositoryVisibility = 'PUBLIC' | 'PRIVATE' | 'INTERNAL'

type GhIssueTemplateDirResponse = {
    data?: {
        // Whether the OWNER (not the repo) is a personal account or an
        // organization — see resolveIssueTemplatesForRepo's use of this
        // to interpret a NOT_FOUND on the `.github` fetch.
        repositoryOwner?: { __typename?: string | null } | null
        repository?: {
            visibility?: GhRepositoryVisibility | null
            // GitHub's own, already-inheritance-resolved answer to "can the
            // viewer create a blank issue here" — see resolveIssueTemplatesForRepo.
            isBlankIssuesEnabled?: boolean | null
            issueTemplateDir?: {
                entries?: Array<{ name: string; object?: { text?: string | null } | null } | null>
            } | null
        } | null
    }
    errors?: Array<{ message: string }>
}

type IssueTemplateDirTarget = { host: string; owner: string; repo: string }

async function runGhGraphqlIssueTemplateDir(target: IssueTemplateDirTarget): Promise<GhIssueTemplateDirResponse> {
    const stdout = await execGhGraphql(target.host, ISSUE_TEMPLATE_DIR_QUERY, { owner: target.owner, repo: target.repo })
    try {
        return JSON.parse(stdout) as GhIssueTemplateDirResponse
    } catch {
        throw new Error('gh api graphql returned non-JSON output')
    }
}

// `config.yml` is settings, not a template — excluded from the
// returned list rather than attempted as a form (it has no `body`, so
// parseIssueFormYaml would correctly mark it unsupported anyway, but
// filtering it out here keeps a stray "unsupported" entry from ever
// appearing in the picker for what every repo with a config file has).
// GitHub resolves `issueTemplateDir` to `null` when the path doesn't exist
// at all (vs. `{ entries: [] }` for an empty-but-present directory) —
// exactly the signal needed to know whether this repo has *any* issue
// templates of its own before considering the owner's `.github` fallback.
function repoHasNoIssueTemplateDir(response: GhIssueTemplateDirResponse): boolean {
    return response.data?.repository?.issueTemplateDir == null
}

// repoHasNoIssueTemplateDir alone only proves the *directory* exists, not
// that it defines anything GitHub's own chooser would recognize (review
// finding, tiann/hapi#2147): a directory containing only a README.md (a
// widespread convention for documenting the templates in this directory)
// still passes that check, which used to skip the owner's `.github`
// inheritance fallback entirely — exactly backwards, since GitHub itself
// would still inherit for a repo whose local directory has no valid
// template or config.yml. Counts every entry parseIssueTemplateDirResponse
// would accept as a template candidate, including one HAPI's own picker
// can't render for a feature GitHub itself still recognizes
// (`kind: 'unsupported', githubValid: true`) — GitHub's chooser still
// offers that one, so it's still a local override as far as inheritance
// eligibility goes. A genuinely malformed file (`githubValid: false` —
// bad YAML, missing body/label/options, an unrecognized field type) does
// NOT count: GitHub's own chooser would never have offered it either,
// so a repo whose only local file is one of these must still inherit the
// owner's policy (review finding, tiann/hapi#2147, follow-up).
function repoHasLocalIssueTemplateCoverage(response: GhIssueTemplateDirResponse): boolean {
    if (repoHasNoIssueTemplateDir(response)) return false
    const { templates, hasConfig } = parseIssueTemplateDirResponse(response)
    const hasGithubValidTemplate = templates.some(t => t.kind !== 'unsupported' || t.githubValid)
    return hasGithubValidTemplate || hasConfig
}

// Governs both the template LIST shown in the picker and whether the
// `.github` repo's own config.yml is an APPLICABLE source for blank-issue
// policy (see resolveIssueTemplatesForRepo — round 11 found isBlankIssuesEnabled
// alone isn't sufficient, since it's viewer-scoped; the config this
// function gates is still the other half of the answer).
//
// GitHub only inherits default community files (issue templates,
// config.yml) from an owner's `.github` repo when that repo is eligible:
// PUBLIC always is; PRIVATE never is, even for repos the same owner
// controls (review finding: the hub's gh account can often read an org's
// private `.github` repo, which must not leak its templates/policy into a
// board whose own repo has none). Fail closed: if visibility can't be
// determined, treat it as ineligible rather than risk inheriting a
// template list or policy from a repo GitHub itself wouldn't use as a
// fallback.
//
// INTERNAL is eligible only when the operator opts in (HAPI_BOARD_ALLOW_
// INTERNAL_GITHUB_FALLBACK=1/true/yes). GitHub's docs require inheriting
// from an internal `.github` repo specifically for GitHub Enterprise
// Managed User (EMU) organizations — but no API field distinguishes an
// EMU org from an ordinary Enterprise-Cloud one that merely happens to
// have an internal `.github` repo (checked GraphQL Organization/Enterprise
// types and REST /orgs/{org}; that distinction sits behind enterprise-
// admin scopes a repo token won't have — the one observable signal, an
// underscore suffix on EMU user logins, is a *user* property that would
// require enumerating org members to use, well beyond what this check
// should be doing). Defaulting INTERNAL to ineligible avoids that cosmetic
// risk (an ordinary Enterprise org's internal repo being used as a
// template/policy source GitHub's own UI might not honor) for the common
// case; an operator who knows their own org is EMU can opt in explicitly.
function isEligibleIssueTemplateFallback(response: GhIssueTemplateDirResponse): boolean {
    const visibility = response.data?.repository?.visibility
    if (visibility === 'PUBLIC') return true
    if (visibility === 'INTERNAL') return isInternalGithubFallbackAllowed()
    return false
}

function isInternalGithubFallbackAllowed(): boolean {
    const raw = process.env.HAPI_BOARD_ALLOW_INTERNAL_GITHUB_FALLBACK?.trim().toLowerCase()
    return raw === '1' || raw === 'true' || raw === 'yes'
}

function parseIssueTemplateDirResponse(response: GhIssueTemplateDirResponse): { templates: IssueTemplate[]; blankIssuesEnabled: boolean; hasConfig: boolean } {
    const entries = response.data?.repository?.issueTemplateDir?.entries ?? []
    const templates: IssueTemplate[] = []
    let blankIssuesEnabled = true
    let hasConfig = false
    for (const entry of entries) {
        if (!entry || typeof entry.object?.text !== 'string') continue
        const lowerName = entry.name.toLowerCase()
        // GitHub's own chooser only ever reads `.yml` for both config and
        // form templates — never `.yaml` (review finding, tiann/hapi#2147,
        // follow-up). GitHub's docs instruct creating a form at
        // `.github/ISSUE_TEMPLATE/FORM-NAME.yml` and refer to the config
        // file only as `config.yml`, never documenting `.yaml` as an
        // accepted alternative for either. Confirmed live too, for the
        // config half specifically: bmad-code-org/BMAD-METHOD's real
        // `config.yaml` declares `contact_links`/`blank_issues_enabled`,
        // but GitHub's `Repository.contactLinks`/`isBlankIssuesEnabled`
        // fields return GitHub's own defaults (`[]`/`true`) as if the file
        // didn't exist (`Repository.issueTemplates` can't make the same
        // live comparison for the forms half — it only ever surfaces
        // legacy `.md` templates, empty for `.yml` forms too). Treating
        // `.yaml` as equivalent to `.yml` let a repo whose only local file
        // used that extension read as having a confirmed override,
        // skipping the owner's `.github` inheritance for a file GitHub
        // itself never looks at — exactly the bypass the whole-directory
        // inheritance rule above is supposed to prevent.
        if (lowerName === 'config.yml') {
            const parsedConfig = parseIssueTemplateConfig(entry.object.text)
            blankIssuesEnabled = parsedConfig.blankIssuesEnabled
            // Only a config.yml that actually parsed counts as a local
            // override for inheritance-eligibility purposes (review
            // finding, tiann/hapi#2147, follow-up) — the fail-open default
            // above is the right call for "don't block blank issues over a
            // broken file," but an unparseable file provides no real
            // configuration to override the owner's .github policy with.
            hasConfig = parsedConfig.valid
        } else if (lowerName.endsWith('.yml')) {
            templates.push(parseIssueFormYaml(entry.name, entry.object.text))
        } else if (
            lowerName.endsWith('.md')
            && lowerName !== 'readme.md'
            && hasRequiredLegacyTemplateFrontmatter(entry.object.text)
        ) {
            // README.md (a widespread convention for documenting the
            // templates in this directory) and any other .md lacking a
            // `name` in its frontmatter aren't templates GitHub's own
            // chooser would offer either — parseLegacyIssueTemplate stays
            // deliberately lenient about frontmatter quality for callers
            // that accept a file as a template candidate by other means, but
            // this discovery loop decides candidacy itself, so the stricter,
            // GitHub-matching check belongs here (review finding, tiann/hapi#2147).
            templates.push(parseLegacyIssueTemplate(entry.name, entry.object.text))
        }
    }
    return { templates, blankIssuesEnabled, hasConfig }
}

const execFileAsync = promisify(execFile)

type ProjectQueryTarget = {
    host: string
    ownerLogin: string
    projectNumber: number
    statusFieldName: string
    viewNumber?: number
}

type ProjectLookupTarget = {
    host: string
    ownerLogin: string
    projectNumber: number
}

type ProjectViewLookupTarget = {
    host: string
    ownerLogin: string
    projectNumber: number
    viewNumber: number
}

// Shared by every `gh` invocation below — surfaces a clear message for the
// "gh isn't installed" case instead of a raw ENOENT, and otherwise prefers
// gh's own stderr (the actually-useful part of a failure) over Node's
// generic "Command failed" error text.
function normalizeGhError(error: unknown, prefix?: string): Error {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        return new Error('gh CLI not available: spawn gh ENOENT')
    }
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : ''
    const message = stderr || (error instanceof Error ? error.message : String(error))
    return new Error(prefix ? `${prefix}: ${message}` : message)
}

// Distinguishes "this repository genuinely does not exist" from any other
// `gh api graphql` failure (auth expired, rate-limited, network drop,
// malformed query) — review finding: a blanket catch-and-ignore around the
// optional owner-`.github` fallback would also hide a real failure on that
// specific call as if it just meant "no inherited templates," which could
// silently point an operator at the wrong (empty) issue-template policy for
// a repo whose `.github` fallback actually DOES have templates but errored
// for an unrelated reason. `gh api graphql` prints the full GraphQL response
// — including the structured `errors[].type` — to its own stdout even while
// exiting nonzero (confirmed by hand: `gh api graphql` against a repo that
// truly doesn't exist exits 1, but execFile's rejected error still carries
// that JSON on `.stdout`), so this reads the type directly rather than
// pattern-matching gh's human-readable stderr text, which could change
// format or differ between github.com and a GHE host.
function isGhGraphqlNotFoundError(error: unknown): boolean {
    if (!error || typeof error !== 'object' || !('stdout' in error)) {
        return false
    }
    try {
        const parsed = JSON.parse(String((error as { stdout: unknown }).stdout)) as { errors?: Array<{ type?: string }> }
        return Array.isArray(parsed.errors) && parsed.errors.some(e => e?.type === 'NOT_FOUND')
    } catch {
        return false
    }
}

export class GhGraphqlNotFoundError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'GhGraphqlNotFoundError'
    }
}

// The issue itself exists on GitHub by the time this can throw — see
// createIssue's own comment for why assignees are applied as a second,
// separate call rather than a `gh issue create --assignee` flag — so the
// caller must not treat this the same as "nothing was created." Mirrors
// the existing createIssue-succeeds-then-addItemToProject-fails pattern:
// carry the URL forward so the route can report a partial failure instead
// of inviting a retry that creates a second, duplicate issue.
export class CreateIssueAssigneesFailedError extends Error {
    url: string

    constructor(url: string, message: string) {
        super(message)
        this.name = 'CreateIssueAssigneesFailedError'
        this.url = url
    }
}

// Async (not spawnSync): this runs on the shared hub event loop, and a slow
// or rate-limited GitHub response must not stall every other request in
// flight (SSE streams, unrelated API calls) for the duration of the call.
async function execGhGraphql(host: string, query: string, variables: Record<string, string | number | undefined>): Promise<string> {
    const args = ['api', '--hostname', host, 'graphql', '-f', `query=${query}`]
    for (const [key, value] of Object.entries(variables)) {
        // Omit entirely rather than sending an empty string — `$itemsFilter:
        // String` is nullable, and a missing variable resolves to null (no
        // filter), not an empty-string filter GitHub might interpret differently.
        if (value === undefined) continue
        args.push(typeof value === 'number' ? '-F' : '-f', `${key}=${value}`)
    }
    try {
        // Node's execFile defaults maxBuffer to 1MB — the items query pulls
        // every item's full markdown body (up to 100 items), which can
        // exceed that on a board with long descriptions; without raising it
        // here `gh` gets SIGTERM'd mid-response and the whole board 502s.
        const result = await execFileAsync('gh', args, { encoding: 'utf-8', timeout: GH_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 })
        return result.stdout
    } catch (error) {
        if (isGhGraphqlNotFoundError(error)) {
            throw new GhGraphqlNotFoundError(normalizeGhError(error, 'gh api graphql failed').message)
        }
        throw normalizeGhError(error, 'gh api graphql failed')
    }
}

// Non-GraphQL `gh` subcommands (issue/pr close-reopen-comment, project
// item-edit) — GH_HOST routes them to the right host the same way
// `--hostname` does for `gh api`, confirmed by hand against both github.com
// and the real lhs.ghe.com host before landing this (gh project field-list
// --owner lockhouse correctly listed that GHE project's fields under
// GH_HOST=lhs.ghe.com). Set unconditionally rather than relying on `gh`
// inferring the host from a URL argument, for the same reason execGhGraphql
// always passes --hostname explicitly: no silent dependency on ambient state.
async function execGh(args: string[], host: string): Promise<string> {
    try {
        const result = await execFileAsync('gh', args, {
            encoding: 'utf-8',
            timeout: GH_TIMEOUT_MS,
            env: { ...process.env, GH_HOST: host }
        })
        return result.stdout
    } catch (error) {
        throw normalizeGhError(error)
    }
}

// `gh project item-edit`'s name-based flags (`--owner`/`--url`/`--field`/
// `--value`) were only added in cli/cli#13807, first released in gh 2.97.0 —
// every earlier version rejects them as unrecognized flags, so every status
// change on an older `gh` fails outright with a confusing CLI error (review
// finding, tiann/hapi#2147). Probed fresh per call rather than cached: status
// changes aren't a hot path, and a cache would need its own invalidation path
// for an operator upgrading `gh` mid-session.
const MIN_GH_VERSION_FOR_STATUS_EDIT = [2, 97, 0] as const

export function parseGhVersion(stdout: string): [number, number, number] | null {
    const match = stdout.match(/gh version (\d+)\.(\d+)\.(\d+)/)
    if (!match) return null
    return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function isGhVersionBelow(version: readonly number[], minimum: readonly number[]): boolean {
    for (let i = 0; i < minimum.length; i += 1) {
        const diff = (version[i] ?? 0) - (minimum[i] ?? 0)
        if (diff !== 0) return diff < 0
    }
    return false
}

// Fails open on any probe trouble (missing binary, unexpected output, timeout)
// rather than blocking status changes a working `gh` could actually perform —
// this is a clearer error for the common old-CLI case, not a hard gate.
async function checkGhVersionForStatusEdit(host: string): Promise<string | null> {
    let stdout: string
    try {
        stdout = await execGh(['--version'], host)
    } catch {
        return null
    }
    const version = parseGhVersion(stdout)
    if (!version || !isGhVersionBelow(version, MIN_GH_VERSION_FOR_STATUS_EDIT)) {
        return null
    }
    return `Changing status requires gh CLI ${MIN_GH_VERSION_FOR_STATUS_EDIT.join('.')} or newer (detected ${version.join('.')}) — upgrade gh on the hub machine and try again.`
}

export type BoardItemActionTarget = { host: string; url: string; isPullRequest: boolean }
export type BoardItemStatusTarget = { host: string; ownerLogin: string; projectNumber: number; url: string; fieldName: string; status: string | null }
export type CreateIssueTarget = { host: string; repo: string; title: string; body: string; labels: string[]; assignees: string[] }
export type AddItemToProjectTarget = { host: string; ownerLogin: string; projectNumber: number; issueUrl: string }

export type BoardItemActions = {
    close: (target: BoardItemActionTarget, comment?: string) => Promise<void>
    reopen: (target: BoardItemActionTarget, comment?: string) => Promise<void>
    comment: (target: BoardItemActionTarget, body: string) => Promise<void>
    edit: (target: BoardItemActionTarget, fields: { title?: string; body?: string }) => Promise<void>
    setStatus: (target: BoardItemStatusTarget) => Promise<void>
    setAssignees: (target: BoardItemActionTarget, addLogins: string[], removeLogins: string[]) => Promise<void>
    /** Returns the created issue's canonical URL, parsed from `gh issue create`'s own stdout. */
    createIssue: (target: CreateIssueTarget) => Promise<string>
    addItemToProject: (target: AddItemToProjectTarget) => Promise<void>
}

export const defaultBoardItemActions: BoardItemActions = {
    close: async (target, comment) => {
        const args = [target.isPullRequest ? 'pr' : 'issue', 'close', target.url]
        if (comment) args.push('--comment', comment)
        await execGh(args, target.host)
    },
    reopen: async (target, comment) => {
        const args = [target.isPullRequest ? 'pr' : 'issue', 'reopen', target.url]
        if (comment) args.push('--comment', comment)
        await execGh(args, target.host)
    },
    comment: async (target, body) => {
        const args = [target.isPullRequest ? 'pr' : 'issue', 'comment', target.url, '--body', body]
        await execGh(args, target.host)
    },
    edit: async (target, fields) => {
        const args = [target.isPullRequest ? 'pr' : 'issue', 'edit', target.url]
        if (fields.title !== undefined) args.push('--title', fields.title)
        if (fields.body !== undefined) args.push('--body', fields.body)
        await execGh(args, target.host)
    },
    // Name-based (project number + owner + item URL + field name + option
    // name), not the ID-based `--id/--field-id/--project-id` form: `gh
    // project item-edit` resolves all of those from names on its own
    // (confirmed by hand), so there's no need to thread through GraphQL node
    // IDs for status-change at all. `status: null` uses `--clear` instead of
    // `--value` — confirmed by hand (and live against the real demo board,
    // clear then restore) that `--clear` works with this same name-based
    // targeting, not just the ID-based form (Codex review, hapi#238: a card
    // could never be moved back to the unassigned/no-status bucket from
    // HAPI before this).
    setStatus: async (target) => {
        const versionError = await checkGhVersionForStatusEdit(target.host)
        if (versionError) {
            throw new Error(versionError)
        }
        const args = [
            'project', 'item-edit', String(target.projectNumber),
            '--owner', target.ownerLogin,
            '--url', target.url,
            '--field', target.fieldName,
        ]
        if (target.status === null) {
            args.push('--clear')
        } else {
            args.push('--value', target.status)
        }
        await execGh(args, target.host)
    },
    // Confirmed by hand (`gh issue/pr edit --help`, gh 2.98.0): both flags
    // support comma-separated multiple logins and can be combined in a
    // single invocation. Routed through the same `requireBoardAndValidUrl`
    // gate the other write actions use — assignee changes get the same
    // project-membership/view-filter verification, not a quieter exception
    // (design-consult review, hapi#238).
    setAssignees: async (target, addLogins, removeLogins) => {
        const args = [target.isPullRequest ? 'pr' : 'issue', 'edit', target.url]
        if (addLogins.length > 0) args.push('--add-assignee', addLogins.join(','))
        if (removeLogins.length > 0) args.push('--remove-assignee', removeLogins.join(','))
        await execGh(args, target.host)
    },
    // `--repo <host>/<owner>/<repo>` (the full `[HOST/]OWNER/REPO` form `gh
    // issue create --help` documents), not bare `<owner>/<repo>` relying on
    // GH_HOST: every other write action in this file deliberately never
    // trusts GH_HOST alone to pick the right host for a non-URL-bearing
    // command (see execGh's own doc comment on this exact class of
    // ambiguity) — passing the host explicitly in the flag itself removes
    // any doubt. `gh issue create` prints the created issue's URL as its
    // last stdout line on success; nothing else in its non-interactive
    // output does.
    //
    // Assignees are applied as a SEPARATE `gh issue edit --add-assignee`
    // call, never a `--assignee` flag on the create itself (review finding,
    // tiann/hapi#2147, follow-up) — confirmed against GitHub CLI's own
    // source (api.IssueCreate, v2.97.0): assignee application on
    // github.com runs as its own GraphQL mutation *after* the issue
    // already exists, and the `issue create` command does a bare early
    // return without ever printing the URL if that second mutation fails.
    // A single combined call would leave the hub with no URL at all for
    // an issue that genuinely exists — an unrecoverable orphan a retry can
    // only make worse (a second, duplicate issue, with the first still
    // never surfaced anywhere).
    createIssue: async (target) => {
        const args = ['issue', 'create', '--repo', `${target.host}/${target.repo}`, '--title', target.title, '--body', target.body]
        for (const label of target.labels) args.push('--label', label)
        const stdout = await execGh(args, target.host)
        const url = stdout.trim().split('\n').pop()?.trim()
        if (!url) {
            throw new Error('gh issue create did not return a URL')
        }
        if (target.assignees.length > 0) {
            try {
                await execGh(['issue', 'edit', url, '--add-assignee', target.assignees.join(',')], target.host)
            } catch (error) {
                throw new CreateIssueAssigneesFailedError(
                    url, error instanceof Error ? error.message : 'Failed to apply assignees'
                )
            }
        }
        return url
    },
    // Name-based, same pattern setStatus already uses above — no GraphQL
    // project node ID needed for `gh project item-add` either.
    addItemToProject: async (target) => {
        await execGh(['project', 'item-add', String(target.projectNumber), '--owner', target.ownerLogin, '--url', target.issueUrl], target.host)
    }
}

// A write-action target URL must match the board's own host and be a
// well-formed issue/pull-request path — without this, a JWT caller could
// pass an arbitrary URL and have the hub shell out `gh issue close
// <attacker-controlled-url>` against it, the same SSRF-class exposure the
// board-add host allowlist closed for reads (hapi#238).
export type ValidatedItemUrl = { url: string; isPullRequest: boolean; owner: string; repo: string }

// Confirmed by hand: `gh issue/pr close|reopen|comment <url>` dials the URL's
// own embedded host for the network request regardless of GH_HOST or any
// other ambient config — `GH_HOST=github.com gh issue view
// https://attacker.example/o/r/issues/1` still attempts to connect to
// attacker.example. That makes this check the *only* real defense, not
// defense-in-depth alongside GH_HOST, so it rebuilds a canonical URL from
// validated parts rather than trusting the client-supplied string to reach
// `gh` unchanged — eliminates any risk of the hub's URL parser (WHATWG) and
// gh's own (Go's net/url) disagreeing on what a given string resolves to.
// Also derives `isPullRequest` from the validated path itself rather than
// trusting a client-supplied boolean, which could otherwise mismatch the
// actual resource and run the wrong `gh issue`/`gh pr` verb against it.
export function parseValidatedItemUrl(url: string, board: Pick<StoredTodoBoard, 'host'>): ValidatedItemUrl | null {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return null
    }
    if (parsed.protocol !== 'https:') {
        return null
    }
    // `.host` (not `.hostname`) — a GHE board on a non-default port stores
    // `board.host` as `host:port` (parseProjectUrl captures everything up to
    // the next `/`), while `.hostname` silently drops the port. Comparing
    // against `.hostname` rejected every write for a port-qualified board
    // even though the board itself can be added and read fine (Codex
    // review); rebuilding the canonical URL from `.hostname` had the same
    // bug the other direction — it would have handed `gh` a URL pointed at
    // the default port instead of the board's actual one.
    //
    // Normalized before comparing (Codex review, hapi#238, second finding on
    // this path): `board.host` is captured verbatim by parseProjectUrl's
    // regex, so a board added from a URL that explicitly includes the HTTPS
    // default port (`ghe.example:443`) stores it that way — but WHATWG
    // `URL.host` always strips an explicit default port, so `parsed.host`
    // for the exact same host never carries `:443`. Comparing the two
    // unnormalized rejected every item on that board. Stripping a trailing
    // `:443` from both sides before comparing (this feature is HTTPS-only —
    // `parsed.protocol !== 'https:'` already returned above) makes the
    // comparison agree regardless of which form either side happens to use.
    const normalizeHttpsAuthority = (host: string) => host.replace(/:443$/, '')
    if (normalizeHttpsAuthority(parsed.host.toLowerCase()) !== normalizeHttpsAuthority(board.host.toLowerCase())) {
        return null
    }
    const match = /^\/([^/]+)\/([^/]+)\/(issues|pull)\/(\d+)\/?$/.exec(parsed.pathname)
    if (!match) {
        return null
    }
    const [, owner, repo, kind, number] = match
    return {
        url: `https://${parsed.host}/${owner}/${repo}/${kind}/${number}`,
        isPullRequest: kind === 'pull',
        owner: owner!,
        repo: repo!
    }
}

async function runGhGraphqlView(target: ProjectViewLookupTarget): Promise<GhProjectViewResponse> {
    const stdout = await execGhGraphql(target.host, PROJECT_VIEW_QUERY, {
        login: target.ownerLogin,
        number: target.projectNumber,
        viewNumber: target.viewNumber
    })
    try {
        return JSON.parse(stdout) as GhProjectViewResponse
    } catch {
        throw new Error('gh api graphql returned non-JSON output')
    }
}

// A board's items connection had no pagination at all until now — a board
// with more than 100 items (Lockhouse Work: well over 100) silently dropped
// everything past page 1, so a card recently moved into view (or any item
// past that boundary) never appeared no matter how many times "refresh" was
// pressed — manual refresh re-ran the exact same first-100 query, not a real
// re-fetch of the whole board (operator-reported dogfood bug, #431 missing).
// Caps at MAX_ITEM_PAGES pages (2000 items) rather than looping until
// genuinely exhausted — a real safety bound against a pathological project,
// while comfortably covering every board size seen in practice; if a board
// ever legitimately exceeds that, the extra items are dropped the same way
// they always were, not a new regression.
const MAX_ITEM_PAGES = 20

export async function fetchAllProjectItems(execPage: (after: string | undefined) => Promise<string>): Promise<GhProjectV2Response> {
    const firstStdout = await execPage(undefined)
    let response: GhProjectV2Response
    try {
        response = JSON.parse(firstStdout) as GhProjectV2Response
    } catch {
        throw new Error('gh api graphql returned non-JSON output')
    }

    const project = response.data?.repositoryOwner?.projectV2
    if (response.errors?.length || !project?.items) {
        return response
    }

    const allNodes = [...(project.items.nodes ?? [])]
    let pageInfo = project.items.pageInfo
    let pageCount = 1
    while (pageInfo?.hasNextPage && pageInfo.endCursor && pageCount < MAX_ITEM_PAGES) {
        const stdout = await execPage(pageInfo.endCursor)
        let pageResponse: GhProjectV2Response
        try {
            pageResponse = JSON.parse(stdout) as GhProjectV2Response
        } catch {
            throw new Error('gh api graphql returned non-JSON output')
        }
        if (pageResponse.errors?.length) {
            return pageResponse
        }
        const pageItems = pageResponse.data?.repositoryOwner?.projectV2?.items
        allNodes.push(...(pageItems?.nodes ?? []))
        pageInfo = pageItems?.pageInfo
        pageCount += 1
    }

    project.items.nodes = allNodes
    return response
}

async function runGhGraphql(target: ProjectQueryTarget): Promise<GhProjectV2Response> {
    if (target.viewNumber === undefined) {
        return fetchAllProjectItems(after => execGhGraphql(target.host, PROJECT_QUERY, {
            login: target.ownerLogin,
            number: target.projectNumber,
            statusField: target.statusFieldName,
            after
        }))
    }

    const viewResponse = await runGhGraphqlView({
        host: target.host,
        ownerLogin: target.ownerLogin,
        projectNumber: target.projectNumber,
        viewNumber: target.viewNumber
    })
    const resolved = resolveProjectView(viewResponse, target.viewNumber)
    if (!resolved.ok) {
        throw new Error(resolved.error)
    }

    return fetchAllProjectItems(after => execGhGraphql(target.host, PROJECT_QUERY_FILTERED, {
        login: target.ownerLogin,
        number: target.projectNumber,
        statusField: target.statusFieldName,
        itemsFilter: resolved.itemsFilter,
        after
    }))
}

export type ResolveProjectViewResult =
    | { ok: true; title: string | undefined; viewName: string | undefined; itemsFilter: string | undefined }
    | { ok: false; error: string }

/**
 * Pure (no gh/execFile), so it's unit-testable without mocking a subprocess —
 * unlike the gh-invoking functions around it. Used by both POST /todo-boards
 * (needs title + view name for the label) and runGhGraphql's items path
 * (needs just the filter) so "project not found" vs "view not found" are a
 * single source of truth instead of two independently-maintained checks that
 * drifted (hapi#238 Codex-adjacent self-review: GET items used to 502 with a
 * generic thrown Error for both cases instead of 404 like POST already did).
 *
 * Treats an empty/whitespace-only `filter` the same as a missing one — the
 * underlying GraphQL field is untyped-nullable `String`, and an empty string
 * is observed in practice (e.g. after a view's filter is cleared via the API
 * rather than never having been set), not just `null`.
 */
export function resolveProjectView(viewResponse: GhProjectViewResponse, viewNumber: number): ResolveProjectViewResult {
    if (viewResponse.errors?.length) {
        return { ok: false, error: viewResponse.errors.map(e => e.message).join('; ') }
    }
    const projectV2 = viewResponse.data?.repositoryOwner?.projectV2
    if (!projectV2) {
        return { ok: false, error: 'Project not found, or not accessible with the current gh auth' }
    }
    if (!projectV2.view) {
        return { ok: false, error: `View ${viewNumber} not found on this project` }
    }
    const trimmedFilter = projectV2.view.filter?.trim()
    return {
        ok: true,
        title: projectV2.title,
        viewName: projectV2.view.name,
        itemsFilter: trimmedFilter ? trimmedFilter : undefined
    }
}

async function runGhGraphqlTitle(target: ProjectLookupTarget): Promise<GhProjectTitleResponse> {
    const stdout = await execGhGraphql(target.host, PROJECT_TITLE_QUERY, {
        login: target.ownerLogin,
        number: target.projectNumber
    })
    try {
        return JSON.parse(stdout) as GhProjectTitleResponse
    } catch {
        throw new Error('gh api graphql returned non-JSON output')
    }
}

/** Normalizes one of the four scalar-ish field-value shapes to a display string; returns null for a type this UI doesn't render (iteration, reviewer, etc.) rather than guessing. */
function formatCustomFieldValue(node: GhFieldValueNode | null | undefined): string | null {
    if (!node) return null
    switch (node.__typename) {
        case 'ProjectV2ItemFieldSingleSelectValue':
            return 'name' in node && node.name ? node.name : null
        case 'ProjectV2ItemFieldTextValue':
            return 'text' in node && node.text ? node.text : null
        case 'ProjectV2ItemFieldNumberValue':
            return 'number' in node && typeof node.number === 'number' ? String(node.number) : null
        case 'ProjectV2ItemFieldDateValue':
            return 'date' in node && node.date ? node.date : null
        default:
            return null
    }
}

function mapItems(response: GhProjectV2Response, statusFieldName: string): BoardItem[] {
    const nodes = response.data?.repositoryOwner?.projectV2?.items?.nodes ?? []
    const items: BoardItem[] = []
    for (const node of nodes) {
        if (!node?.content) {
            continue
        }
        const customFields: BoardItem['customFields'] = []
        for (const fieldValue of node.fieldValues?.nodes ?? []) {
            const fieldName = fieldValue?.field?.name
            // Excludes the dedicated Status field — already surfaced via
            // fieldValueByName/statusOrder, would otherwise duplicate here.
            if (!fieldName || fieldName === statusFieldName) continue
            const value = formatCustomFieldValue(fieldValue)
            if (value === null) continue
            customFields.push({ name: fieldName, value })
        }

        items.push({
            id: node.id,
            title: node.content.title ?? '(untitled)',
            url: node.content.url ?? null,
            number: node.content.number ?? null,
            repo: node.content.repository?.nameWithOwner ?? null,
            state: node.content.state ?? null,
            status: node.fieldValueByName?.name ?? null,
            updatedAt: node.content.updatedAt ?? null,
            body: node.content.body ?? null,
            isPullRequest: node.content.__typename === 'PullRequest',
            createdAt: node.content.createdAt ?? null,
            closedAt: node.content.closedAt ?? null,
            author: node.content.author ? { login: node.content.author.login, avatarUrl: node.content.author.avatarUrl } : null,
            assignees: (node.content.assignees?.nodes ?? []).filter((a): a is { login: string; avatarUrl: string } => a !== null),
            labels: (node.content.labels?.nodes ?? []).filter((l): l is { name: string; color: string } => l !== null),
            milestone: node.content.milestone ? { title: node.content.milestone.title, dueOn: node.content.milestone.dueOn } : null,
            customFields
        })
    }
    return items
}

/**
 * Accepts the handful of GitHub Projects v2 URL shapes `gh` itself surfaces:
 * `https://github.com/users/<handle>/projects/<n>`,
 * `https://github.com/orgs/<org>/projects/<n>`, and the GHE equivalent on
 * any other host. `gh project` takes `--owner` uniformly for both users and
 * orgs, so the user/org distinction in the URL only matters for parsing, not
 * for the resulting `gh api` call.
 *
 * Also accepts a trailing `/views/<n>` — a saved, filtered view of the same
 * project (same items, a server-stored `filter` query string applied).
 * Adding a view URL creates a *separate* board id from the plain project URL
 * (`makeBoardId`'s optional `viewNumber`), so both can be added side by side:
 * the unfiltered project and one or more restricted views onto it.
 */
export function parseProjectUrl(url: string): { host: string; ownerLogin: string; projectNumber: number; viewNumber?: number } | null {
    // The trailing catch-all must not swallow a malformed `/views/<non-digit>`
    // segment as generic trailing junk — without the negative lookahead,
    // `.../projects/6/views/not-a-number` would silently parse as if the
    // `/views/...` suffix was never there instead of being rejected. The
    // lookahead requires a path-segment boundary right after "views" (`/`,
    // `?`, `#`, or end-of-string) so it only excludes genuine `/views[/...]`
    // segments — not an unrelated trailing path that merely starts with the
    // same letters, like `.../projects/6/viewsomething`.
    const match = /^(?:https?:\/\/)?([^/]+)\/(?:users|orgs)\/([^/]+)\/projects\/(\d+)(?:\/views\/(\d+))?\/?(?:(?!\/views(?:[/?#]|$))[/?#].*)?$/i.exec(url.trim())
    if (!match) {
        return null
    }
    const [, host, ownerLogin, numberRaw, viewNumberRaw] = match
    const projectNumber = Number(numberRaw)
    if (!isValidProjectNumber(projectNumber)) {
        return null
    }
    if (viewNumberRaw === undefined) {
        return { host: host!, ownerLogin: ownerLogin!, projectNumber }
    }
    const viewNumber = Number(viewNumberRaw)
    if (!isValidProjectNumber(viewNumber)) {
        return null
    }
    return { host: host!, ownerLogin: ownerLogin!, projectNumber, viewNumber }
}

// Board hosts default to github.com only — a board-add request's host comes
// straight from a JWT caller's POST body and is passed to `gh api
// --hostname`, which resolves credentials (including any
// GH_ENTERPRISE_TOKEN/GITHUB_ENTERPRISE_TOKEN) for that host. Without an
// allowlist, an attacker-controlled hostname in the URL would make the hub
// send its own enterprise token to that host. Operators who actually run a
// GHE board add it explicitly via HAPI_BOARD_ALLOWED_HOSTS.
function getAllowedBoardHosts(): string[] {
    const raw = process.env.HAPI_BOARD_ALLOWED_HOSTS?.trim()
    if (!raw) {
        return ['github.com']
    }
    return raw.split(',').map(host => host.trim().toLowerCase()).filter(Boolean)
}

function toSummary(board: StoredTodoBoard): { id: string; label: string } {
    return { id: board.id, label: board.label }
}

// To-do boards are read with the hub process's own host-wide `gh` auth, not
// per-namespace credentials. On a hub with more than one JWT namespace, any
// namespace could otherwise request the configured board (which may name a
// real, non-public project via HAPI_BOARD_*) and get its titles and
// drafts back through the operator's own authenticated session. Scope the
// whole feature to the owner namespace, same pattern as hub-settings/usage.
const OWNER_ONLY_ERROR = 'To-do boards are only available to the hub owner'

export function createBoardRoutes(
    dataDir: string,
    jwtSecret: Uint8Array,
    runGraphql: (target: ProjectQueryTarget) => GhProjectV2Response | Promise<GhProjectV2Response> = runGhGraphql,
    runGraphqlTitle: (target: ProjectLookupTarget) => GhProjectTitleResponse | Promise<GhProjectTitleResponse> = runGhGraphqlTitle,
    runGraphqlView: (target: ProjectViewLookupTarget) => GhProjectViewResponse | Promise<GhProjectViewResponse> = runGhGraphqlView,
    actions: BoardItemActions = defaultBoardItemActions,
    runGraphqlMembership: (target: ProjectMembershipTarget) => GhResourceProjectMembershipResponse | Promise<GhResourceProjectMembershipResponse> = runGhGraphqlProjectMembership,
    runGraphqlAssignableUsers: (target: AssignableUsersTarget) => GhAssignableUsersResponse | Promise<GhAssignableUsersResponse> = runGhGraphqlAssignableUsers,
    runGraphqlIssueTemplateDir: (target: IssueTemplateDirTarget) => GhIssueTemplateDirResponse | Promise<GhIssueTemplateDirResponse> = runGhGraphqlIssueTemplateDir,
    runGraphqlComments: (target: ItemCommentsTarget) => GhItemCommentsResponse | Promise<GhItemCommentsResponse> = runGhGraphqlItemComments,
    runGraphqlPlanningStatuses: (target: PlanningStatusesTarget) => GhPlanningStatusesResponse | Promise<GhPlanningStatusesResponse> = runGhGraphqlPlanningStatuses
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    // Shared by the GET picker route and the POST creation route's
    // re-verification (review finding, hapi#238) — both need the exact same
    // "current policy for this repo" answer, including the `.github`
    // inheritance fallback, so there is only one place that can disagree
    // with itself about what's allowed.
    async function resolveIssueTemplatesForRepo(
        host: string, owner: string, repo: string
    ): Promise<{ templates: IssueTemplate[]; blankIssuesEnabled: boolean }> {
        let response = await runGraphqlIssueTemplateDir({ host, owner, repo })
        if (response.errors?.length) {
            throw new Error(response.errors.map(e => e.message).join('; '))
        }
        // NECESSARY but not SUFFICIENT (review finding, tiann/hapi#2147,
        // round 11): GitHub's own answer to "may THIS VIEWER create a
        // blank issue here" is viewer-scoped, not the repo's policy —
        // confirmed against tiann/hapi itself: its own config.yml sets
        // blank_issues_enabled: false, yet isBlankIssuesEnabled reads true
        // for a WRITE-access viewer (GitHub's Maintainers-and-above
        // exception). The hub's own write credential will read true here
        // for most destinations regardless of the repo's actual policy,
        // so this can gate but can never be the sole authority — it still
        // catches "this viewer specifically may not file blank issues"
        // even when the policy below would otherwise allow it.
        const viewerEligible = response.data?.repository?.isBlankIssuesEnabled ?? false
        // A personal (User) account's eligible defaults can only ever come
        // from a PUBLIC `.github` repo (isEligibleIssueTemplateFallback —
        // INTERNAL isn't even a visibility a personal account's repo can
        // have, and PRIVATE is never eligible for anyone). A public repo
        // is visible to any authenticated credential, so this hub's own
        // authenticated NOT_FOUND on `.github` already proves no public
        // one exists FOR A USER OWNER specifically — determinate absence,
        // not an unresolved one (review finding, tiann/hapi#2147, round
        // 13, confirmed against tiann/eadb: isBlankIssuesEnabled: true at
        // viewerPermission: READ — no elevated access, so that true is
        // genuinely policy-derived, not the round-11 maintainer exception).
        // An Organization owner can still have eligible INTERNAL defaults
        // this credential's NOT_FOUND can't rule out (round 10's EMU
        // reasoning) — NOT_FOUND stays indeterminate there.
        const ownerIsPersonalUser = response.data?.repositoryOwner?.__typename === 'User'
        // The other half: the repo's actual policy, read from whichever
        // config.yml is APPLICABLE — the target's own if it has one, else
        // the owner's `.github` repo's, but only when `.github` is
        // eligible to be inherited from at all (see
        // isEligibleIssueTemplateFallback). `policyAllowsBlank` starts
        // true (GitHub's own default when no config exists anywhere).
        //
        // Ineligible isn't the same as unknown (review finding, round 10,
        // restored under the conjunction in round 12): determinate-absent
        // permits, indeterminate denies. A PRIVATE `.github` repo's policy
        // is never read by GitHub for ANY repo it owns — GitHub's own
        // docs require the `.github` repo itself to be public — so that's
        // a determinate "doesn't apply," not an unresolved one; ignore it
        // and keep the true default, same as "no .github repo at all."
        // INTERNAL without the operator's opt-in, and NOT_FOUND on
        // `.github` (this hub can't tell "the repo doesn't exist" from
        // "this credential can't read it"), are indeterminate — there may
        // be a policy we simply cannot see — so those fail closed, same
        // treatment "nothing usable and blank disabled" already gets.
        // `response` is left as the target's own in both fail-closed
        // cases, which is why the final read below doesn't get to supply
        // a true default once this flag is false.
        let policyAllowsBlank = true
        if (!repoHasLocalIssueTemplateCoverage(response) && repo.toLowerCase() !== '.github') {
            try {
                const inherited = await runGraphqlIssueTemplateDir({ host, owner, repo: '.github' })
                if (!inherited.errors?.length && repoHasLocalIssueTemplateCoverage(inherited)) {
                    if (isEligibleIssueTemplateFallback(inherited)) {
                        response = inherited
                    } else if (inherited.data?.repository?.visibility === 'INTERNAL') {
                        policyAllowsBlank = false
                    }
                    // else: PRIVATE — determinately inapplicable, not
                    // unresolved. Ignore it and keep the true default.
                }
                // else: .github has nothing usable either — no override
                // anywhere, policyAllowsBlank keeps its true default.
            } catch (error) {
                if (!(error instanceof GhGraphqlNotFoundError)) {
                    throw error
                }
                if (!ownerIsPersonalUser) {
                    policyAllowsBlank = false
                }
                // else: a User owner's only possible eligible source is a
                // public .github repo, and this NOT_FOUND already proves
                // none exists — keep the true default.
            }
        }
        const { templates, blankIssuesEnabled: applicablePolicy } = parseIssueTemplateDirResponse(response)
        if (policyAllowsBlank) {
            policyAllowsBlank = applicablePolicy
        }
        return { templates, blankIssuesEnabled: viewerEligible && policyAllowsBlank }
    }

    app.get('/todo-boards', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const boards = await loadBoards(dataDir)
        const body: BoardsResponse = { boards: boards.map(toSummary) }
        return c.json(body)
    })

    app.post('/todo-boards', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = AddBoardRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body — expected { url: string }' }, 400)
        }
        const target = parseProjectUrl(parsed.data.url)
        if (!target) {
            return c.json({ error: 'Could not parse a GitHub Projects URL (expected e.g. https://github.com/users/<handle>/projects/<n> or .../orgs/<org>/projects/<n>)' }, 400)
        }
        const allowedHosts = getAllowedBoardHosts()
        if (!allowedHosts.includes(target.host.toLowerCase())) {
            return c.json({ error: `Host "${target.host}" is not in the allowed board hosts (${allowedHosts.join(', ')}). Set HAPI_BOARD_ALLOWED_HOSTS to permit it.` }, 400)
        }

        let label: string
        if (target.viewNumber !== undefined) {
            let viewResponse: GhProjectViewResponse
            try {
                viewResponse = await runGraphqlView({ host: target.host, ownerLogin: target.ownerLogin, projectNumber: target.projectNumber, viewNumber: target.viewNumber })
            } catch (error) {
                return c.json({ error: error instanceof Error ? error.message : 'Failed to reach the board' }, 502)
            }
            const resolved = resolveProjectView(viewResponse, target.viewNumber)
            if (!resolved.ok) {
                // Both "project not found" and "view not found" are 404 —
                // the GraphQL-errors case (malformed field name etc.) stays
                // 502, matching the non-view branch below.
                const status = resolved.error.includes('not found') ? 404 : 502
                return c.json({ error: resolved.error }, status)
            }
            const projectLabel = resolved.title || `${target.ownerLogin}/${target.projectNumber}`
            label = resolved.viewName ? `${projectLabel} · ${resolved.viewName}` : `${projectLabel} · View ${target.viewNumber}`
        } else {
            let ghResponse: GhProjectTitleResponse
            try {
                ghResponse = await runGraphqlTitle(target)
            } catch (error) {
                return c.json({ error: error instanceof Error ? error.message : 'Failed to reach the board' }, 502)
            }
            if (ghResponse.errors?.length) {
                return c.json({ error: ghResponse.errors.map(e => e.message).join('; ') }, 502)
            }
            const projectV2 = ghResponse.data?.repositoryOwner?.projectV2
            if (!projectV2) {
                return c.json({ error: 'Project not found, or not accessible with the current gh auth' }, 404)
            }
            label = projectV2.title || `${target.ownerLogin}/${target.projectNumber}`
        }

        const newBoard: StoredTodoBoard = {
            id: makeBoardId(target.host, target.ownerLogin, target.projectNumber, target.viewNumber),
            label,
            host: target.host,
            ownerLogin: target.ownerLogin,
            projectNumber: target.projectNumber,
            statusFieldName: DEFAULT_STATUS_FIELD_NAME,
            doneValues: DEFAULT_DONE_VALUES,
            ...(target.viewNumber !== undefined ? { viewNumber: target.viewNumber } : {})
        }

        // "Add" always means add — the env/default board stays in the list
        // on the very first add rather than being silently dropped. Returning
        // the same `existing` reference back when the id already exists is
        // what makes this idempotent (see updateBoards' no-op write skip).
        const boards = await updateBoards(dataDir, (existing) =>
            existing.some(b => b.id === newBoard.id) ? existing : [...existing, newBoard]
        )

        const body: BoardsResponse = { boards: boards.map(toSummary) }
        return c.json(body)
    })

    app.delete('/todo-boards/:id', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const id = c.req.param('id')
        // Removing the last board now genuinely empties the list (hapi#238
        // — the frontend's explainer handles that state), not re-seeded with
        // the demo default. Returning `existing` unchanged for an id that
        // was never there keeps this a true no-op (skips the write) rather
        // than silently pinning the env-derived seed into settings.json for
        // nothing.
        const boards = await updateBoards(dataDir, (existing) => {
            const filtered = existing.filter(b => b.id !== id)
            return filtered.length === existing.length ? existing : filtered
        })

        const body: BoardsResponse = { boards: boards.map(toSummary) }
        return c.json(body)
    })

    app.get('/todo-boards/:id/items', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const boards = await loadBoards(dataDir)
        const board = boards.find(b => b.id === c.req.param('id'))
        if (!board) {
            return c.json({ error: 'Unknown board' }, 404)
        }

        try {
            const ghResponse = await runGraphql(board)
            if (ghResponse.errors?.length) {
                return c.json({ error: ghResponse.errors.map(e => e.message).join('; ') }, 502)
            }

            const projectV2 = ghResponse.data?.repositoryOwner?.projectV2
            if (!projectV2) {
                // GitHub can return `projectV2: null` with no top-level error
                // (owner exists, project number doesn't or isn't visible to
                // the active gh identity) — without this check the route
                // would 200 with an empty board instead of surfacing why.
                return c.json({ error: 'Project not found, or not accessible with the current gh auth' }, 404)
            }
            if (!Array.isArray(projectV2.field?.options)) {
                // `field(name: $statusField)` resolves to null when no field
                // has that name at all — but when a field DOES exist with
                // that name and just isn't a single-select, the inline
                // `... on ProjectV2SingleSelectField { options { name } }`
                // fragment simply doesn't match and `field` comes back as an
                // empty object (truthy!), not null. Checking `options` is an
                // array catches both shapes instead of silently dumping
                // every item into "No status" for the second one.
                return c.json({ error: `Status field "${board.statusFieldName}" was not found, or is not a single-select field, on this project` }, 502)
            }

            const statusOrder = projectV2.field.options.map(o => o.name)
            const body: BoardItemsResponse = {
                board: toSummary(board),
                statusOrder,
                doneValues: board.doneValues,
                items: mapItems(ghResponse, board.statusFieldName)
            }
            return c.json(body)
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Failed to read board'
            // Matches resolveProjectView's two "not found" messages — a
            // view-scoped board whose view or underlying project vanished
            // (deleted/renamed/access revoked) after being added should 404
            // the same way the plain-project equivalent already does above,
            // not fall through to a generic 502.
            if (message.includes('not found')) {
                return c.json({ error: message }, 404)
            }
            return c.json({ error: message }, 502)
        }
    })

    async function requireBoardAndValidUrl(
        boardId: string,
        url: string
    ): Promise<
        | { ok: true; board: StoredTodoBoard; url: string; isPullRequest: boolean; owner: string; repo: string }
        | { ok: false; error: string; status: 400 | 404 | 502 }
    > {
        const boards = await loadBoards(dataDir)
        const board = boards.find(b => b.id === boardId)
        if (!board) {
            return { ok: false, error: 'Unknown board', status: 404 }
        }
        const validated = parseValidatedItemUrl(url, board)
        if (!validated) {
            return { ok: false, error: 'Item URL does not belong to this board', status: 400 }
        }
        // Host + path shape alone don't prove this issue/PR is actually on
        // the board's project — a project can contain items from any repo on
        // its host. Without this, an authenticated owner-namespace caller
        // could use the hub's `gh` credentials to close/reopen/comment on any
        // same-host issue or PR, not just ones on this board (Codex review).
        let membership: GhResourceProjectMembershipResponse
        try {
            membership = await runGraphqlMembership({
                host: board.host,
                url: validated.url,
                ownerLogin: board.ownerLogin,
                projectNumber: board.projectNumber
            })
        } catch (error) {
            return { ok: false, error: error instanceof Error ? error.message : 'Failed to verify item membership', status: 502 }
        }
        // A parseable response can still carry a GraphQL-level error (partial
        // data from a scope/resolver failure) alongside an empty/missing
        // `projectItems` — without this check, that reads identically to
        // "genuinely not a member" and 400s with a misleading message instead
        // of the 502 every other GraphQL failure in this file gets (Codex
        // review).
        if (membership.errors?.length) {
            return { ok: false, error: membership.errors.map(e => e.message).join('; '), status: 502 }
        }
        if (!isMemberOfProject(membership, board.ownerLogin, board.projectNumber)) {
            return { ok: false, error: 'Item is not part of this board', status: 400 }
        }
        // A view-scoped board exists specifically to restrict exposure to a
        // filtered subset of the project's items — project membership alone
        // isn't enough here, or a write could reach an item the view's
        // filter deliberately hides (Codex review). Reuses the exact
        // view-filtered items fetch the read path already makes (same
        // runGraphql call, same view→itemsFilter resolution) rather than
        // re-implementing GitHub's view-filter query syntax server-side.
        if (board.viewNumber !== undefined) {
            let itemsResponse: GhProjectV2Response
            try {
                itemsResponse = await runGraphql({
                    host: board.host,
                    ownerLogin: board.ownerLogin,
                    projectNumber: board.projectNumber,
                    statusFieldName: board.statusFieldName,
                    viewNumber: board.viewNumber
                })
            } catch (error) {
                return { ok: false, error: error instanceof Error ? error.message : 'Failed to verify item is visible in this view', status: 502 }
            }
            if (itemsResponse.errors?.length) {
                return { ok: false, error: itemsResponse.errors.map(e => e.message).join('; '), status: 502 }
            }
            const visibleItems = mapItems(itemsResponse, board.statusFieldName)
            if (!visibleItems.some(item => item.url === validated.url)) {
                return { ok: false, error: 'Item is not visible in this board\'s view', status: 400 }
            }
        }
        return { ok: true, board, url: validated.url, isPullRequest: validated.isPullRequest, owner: validated.owner, repo: validated.repo }
    }

    app.post('/todo-boards/:id/items/close', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = BoardItemCloseRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body — expected { url: string, comment?: string }' }, 400)
        }
        const resolved = await requireBoardAndValidUrl(c.req.param('id'), parsed.data.url)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        try {
            await actions.close({ host: resolved.board.host, url: resolved.url, isPullRequest: resolved.isPullRequest }, parsed.data.comment)
            return c.json({ ok: true })
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to close item' }, 502)
        }
    })

    app.post('/todo-boards/:id/items/reopen', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = BoardItemReopenRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body — expected { url: string, comment?: string }' }, 400)
        }
        const resolved = await requireBoardAndValidUrl(c.req.param('id'), parsed.data.url)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        try {
            await actions.reopen({ host: resolved.board.host, url: resolved.url, isPullRequest: resolved.isPullRequest }, parsed.data.comment)
            return c.json({ ok: true })
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to reopen item' }, 502)
        }
    })

    app.post('/todo-boards/:id/items/comment', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = BoardItemCommentRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body — expected { url: string, body: string }' }, 400)
        }
        const resolved = await requireBoardAndValidUrl(c.req.param('id'), parsed.data.url)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        try {
            await actions.comment({ host: resolved.board.host, url: resolved.url, isPullRequest: resolved.isPullRequest }, parsed.data.body)
            return c.json({ ok: true })
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to comment on item' }, 502)
        }
    })

    app.post('/todo-boards/:id/items/status', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = BoardItemStatusRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body — expected { url: string, status: string | null }' }, 400)
        }
        const resolved = await requireBoardAndValidUrl(c.req.param('id'), parsed.data.url)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        // GitHub's native issue-statuses coupling (see
        // findClosingNativeStatusMatch) means this write can silently close
        // the real issue — 409 once for confirmation rather than writing
        // blind. `status: null` clears the field and can't resolve to any
        // native status, so it's exempt; an already-confirmed retry
        // (`confirmCloses: true`) skips the lookup and writes straight
        // through.
        if (parsed.data.status !== null && !parsed.data.confirmCloses) {
            const nativeStatusName = await findClosingNativeStatusMatch(
                runGraphqlPlanningStatuses,
                { host: resolved.board.host, owner: resolved.owner, repo: resolved.repo },
                parsed.data.status
            )
            if (nativeStatusName) {
                return c.json({
                    error: `Setting status to "${parsed.data.status}" will also close this issue on GitHub (native status "${nativeStatusName}")`,
                    requiresConfirmation: true,
                    nativeStatusName
                }, 409)
            }
        }
        try {
            await actions.setStatus({
                host: resolved.board.host,
                ownerLogin: resolved.board.ownerLogin,
                projectNumber: resolved.board.projectNumber,
                url: resolved.url,
                fieldName: resolved.board.statusFieldName,
                status: parsed.data.status
            })
            return c.json({ ok: true })
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to update status' }, 502)
        }
    })

    // Populates the assignee picker (design-consult review, hapi#238) —
    // routed through the same requireBoardAndValidUrl gate as every write
    // action below, not just the writes, so a caller can't use this as a
    // side-channel to enumerate assignable users on a repo outside the
    // board's project/view either.
    app.get('/todo-boards/:id/items/assignable-users', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const url = c.req.query('url')
        if (!url) {
            return c.json({ error: 'Missing url query parameter' }, 400)
        }
        const resolved = await requireBoardAndValidUrl(c.req.param('id'), url)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        try {
            const search = c.req.query('search')
            const response = await runGraphqlAssignableUsers({
                host: resolved.board.host,
                owner: resolved.owner,
                repo: resolved.repo,
                query: search && search.trim() ? search.trim() : undefined
            })
            if (response.errors?.length) {
                return c.json({ error: response.errors.map(e => e.message).join('; ') }, 502)
            }
            const body: AssignableUsersResponse = { users: toAssignableUsers(response) }
            return c.json(body)
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to fetch assignable users' }, 502)
        }
    })

    // Title/body edit (operator feedback: board item detail had no way to
    // edit the issue/PR itself — comment-only). Routed through the same
    // requireBoardAndValidUrl gate as every other write action; draft items
    // (no url) never reach a client that could call this at all, same as
    // close/reopen/comment.
    app.post('/todo-boards/:id/items/edit', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = BoardItemEditRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body — expected { url: string, title?: string, body?: string }' }, 400)
        }
        if (parsed.data.title === undefined && parsed.data.body === undefined) {
            return c.json({ error: 'Must specify at least one of title or body' }, 400)
        }
        const resolved = await requireBoardAndValidUrl(c.req.param('id'), parsed.data.url)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        try {
            await actions.edit(
                { host: resolved.board.host, url: resolved.url, isPullRequest: resolved.isPullRequest },
                { title: parsed.data.title, body: parsed.data.body }
            )
            return c.json({ ok: true })
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to edit item' }, 502)
        }
    })

    app.get('/todo-boards/:id/items/comments', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const url = c.req.query('url')
        if (!url) {
            return c.json({ error: 'Missing url query parameter' }, 400)
        }
        const resolved = await requireBoardAndValidUrl(c.req.param('id'), url)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        try {
            const response = await runGraphqlComments({ host: resolved.board.host, url: resolved.url })
            if (response.errors?.length) {
                return c.json({ error: response.errors.map(e => e.message).join('; ') }, 502)
            }
            const body: BoardItemCommentsResponse = { comments: toBoardItemComments(response) }
            return c.json(body)
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to fetch comments' }, 502)
        }
    })

    app.post('/todo-boards/:id/items/assignees', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = BoardItemAssigneesRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body — expected { url: string, addLogins?: string[], removeLogins?: string[] }' }, 400)
        }
        const addLogins = parsed.data.addLogins ?? []
        const removeLogins = parsed.data.removeLogins ?? []
        if (addLogins.length === 0 && removeLogins.length === 0) {
            return c.json({ error: 'Must specify at least one of addLogins or removeLogins' }, 400)
        }
        const resolved = await requireBoardAndValidUrl(c.req.param('id'), parsed.data.url)
        if (!resolved.ok) {
            return c.json({ error: resolved.error }, resolved.status)
        }
        try {
            await actions.setAssignees(
                { host: resolved.board.host, url: resolved.url, isPullRequest: resolved.isPullRequest },
                addLogins,
                removeLogins
            )
            return c.json({ ok: true })
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to update assignees' }, 502)
        }
    })

    // A board has no single "the repo" — a Projects-v2 project can span
    // arbitrary repos on its host — so creation needs an explicit repo,
    // validated only against `board.host` (same trust boundary every other
    // write action in this file already uses), not narrowed to
    // `board.ownerLogin`. Always fetched live, never cached beyond this one
    // response (operator decision, hapi#238): a stale form is worse than one
    // extra `gh api graphql` round trip per "New card" open.
    app.get('/todo-boards/:id/issue-templates', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const boards = await loadBoards(dataDir)
        const board = boards.find(b => b.id === c.req.param('id'))
        if (!board) {
            return c.json({ error: 'Unknown board' }, 404)
        }
        const repoParam = c.req.query('repo')
        const repoResult = repoParam ? GithubRepoSlugSchema.safeParse(repoParam) : null
        if (!repoResult || !repoResult.success) {
            return c.json({ error: 'Missing or invalid repo query parameter — expected owner/name' }, 400)
        }
        const [owner, repo] = repoResult.data.split('/') as [string, string]

        try {
            const { templates, blankIssuesEnabled } = await resolveIssueTemplatesForRepo(board.host, owner, repo)
            const body: GetIssueTemplatesResponse = {
                templates,
                blankAllowed: blankIssuesEnabled,
                githubNewIssueUrl: `https://${board.host}/${owner}/${repo}/issues/new/choose`
            }
            return c.json(body)
        } catch (error) {
            return c.json({ error: error instanceof Error ? error.message : 'Failed to fetch issue templates' }, 502)
        }
    })

    app.post('/todo-boards/:id/items', async (c) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: OWNER_ONLY_ERROR }, 403)
        }
        const boards = await loadBoards(dataDir)
        const board = boards.find(b => b.id === c.req.param('id'))
        if (!board) {
            return c.json({ error: 'Unknown board' }, 404)
        }
        const json = await c.req.json().catch(() => null)
        const parsed = CreateBoardItemRequestSchema.safeParse(json)
        if (!parsed.success) {
            return c.json({ error: 'Invalid body — expected { repo: string, title: string, body: string, templateId: string | null, labels?: string[], assignees?: string[] }' }, 400)
        }

        // Re-verify the repo's CURRENT template policy right before writing
        // (review finding, hapi#238) — the client's choice can be stale: a
        // maintainer may have disabled blank issues, or removed/changed a
        // template, in the window between the picker fetching templates and
        // this submit. A 409 here preserves the client's draft (it never
        // clears on a failed submit) rather than filing something the repo's
        // current policy no longer allows. Skipped on a retry-attach
        // (recoveryToken set): that issue was already created under the
        // policy that applied at the time, and this request creates nothing
        // new — only (re)attaching it to the project.
        //
        // `code: 'template_conflict'` on all three (review finding,
        // tiann/hapi#2147, follow-up): without a machine-readable signal
        // distinct from every other 409/error message, the dialog had no
        // reliable way to tell "stale template, refetch and let the user
        // pick again" apart from any other failure, so it kept resubmitting
        // the same stale revision until the user manually backed all the
        // way out and reopened.
        // Overwritten below once a current template resolves — labels and
        // assignees come from that template, not the client, for the same
        // reason the body does for a structured form: a template's stated
        // labels/assignees are part of its policy, and trusting whatever
        // the client sent would let a submission carry labels or assignees
        // the template itself never declared (review finding,
        // tiann/hapi#2147, round 10). Blank issues have no template, so
        // the client's (always-empty, per the dialog) values stand as-is.
        let issueBody = parsed.data.body
        let issueLabels = parsed.data.labels
        let issueAssignees = parsed.data.assignees
        if (!parsed.data.recoveryToken) {
            const [repoOwner, repoName] = parsed.data.repo.split('/') as [string, string]
            try {
                const { templates, blankIssuesEnabled } = await resolveIssueTemplatesForRepo(board.host, repoOwner, repoName)
                if (parsed.data.templateId === null) {
                    if (!blankIssuesEnabled) {
                        return c.json({ error: 'This repository no longer allows blank issues — pick a template and try again', code: 'template_conflict' }, 409)
                    }
                } else {
                    const current = templates.find(t => t.id === parsed.data.templateId)
                    if (!current || !isUsableIssueTemplate(current)) {
                        return c.json({ error: 'This template is no longer available — pick another and try again', code: 'template_conflict' }, 409)
                    }
                    // templateId existing isn't enough — a maintainer can
                    // edit a template's fields/labels in place, same id,
                    // different content (review finding, hapi#238, follow-up).
                    if (current.revision !== parsed.data.templateRevision) {
                        return c.json({ error: 'This template has changed since you opened it — review it again and try again', code: 'template_conflict' }, 409)
                    }
                    issueLabels = current.labels
                    issueAssignees = current.assignees
                    if (current.kind === 'form') {
                        const answers = parsed.data.answers ?? []
                        const validation = validateIssueFormAnswers(current.fields, answers)
                        if (!validation.valid) {
                            // Not `template_conflict`: the template itself is
                            // current, only the submitted answers fail its
                            // own requirements — the dialog's own submit
                            // button already blocks this in normal use, so
                            // reaching here means a client bypassed it. A
                            // refetch-and-reset (what template_conflict
                            // triggers) would be the wrong recovery for an
                            // unchanged template.
                            return c.json({ error: `"${validation.fieldLabel}" doesn't meet this template's requirements` }, 400)
                        }
                        issueBody = formatIssueBody(current.fields, answers)
                    }
                }
            } catch (error) {
                return c.json({ error: error instanceof Error ? error.message : 'Failed to verify the current issue template policy' }, 502)
            }
        }

        let issueUrl: string
        // Set only by the retry-attach branch's swallowed assignee failure
        // below — carried into the final success response so a retry-only
        // flow that never saw the first attempt's explicit 502 still has
        // some record that the assignees are outstanding (review finding,
        // tiann/hapi#2147, follow-up).
        let assigneesWarning: string | undefined
        if (parsed.data.recoveryToken) {
            // Retry-attach: the issue already exists from a prior submission
            // whose assignee-application and/or project-attach step failed —
            // do not call createIssue again, or this exact retry would be
            // the duplicate it exists to prevent (review finding, hapi#238).
            //
            // Trusts only what's embedded in a token this hub itself signed,
            // never a client-submitted URL/assignees pair (bot review,
            // tiann/hapi#2147, follow-up): an owner-namespace request could
            // otherwise point a retry at an arbitrary issue in the right
            // repo and have the hub edit its assignees or attach it to the
            // board, despite Boards never having created it — the regular
            // assignee-edit route verifies project membership first, and
            // this retry path had nothing equivalent, since the issue isn't
            // on the project yet by definition. The `repo` check below is a
            // belt-and-suspenders sanity check, not the actual trust
            // boundary; the signature itself is.
            const verification = await verifyBoardItemRecoveryToken(jwtSecret, parsed.data.recoveryToken)
            if (!verification.ok) {
                // `code: 'recovery_expired'` only for a genuinely-expired
                // token (bot review, tiann/hapi#2147, follow-up) — not for
                // forged/malformed/wrong-board ones, which have no
                // legitimate prior state the dialog could offer a
                // different recovery path for anyway.
                return c.json({
                    error: 'This retry has expired or no longer matches — start the submission over',
                    ...(verification.expired ? { code: 'recovery_expired' } : {})
                }, 400)
            }
            if (verification.claims.boardId !== board.id || verification.claims.repo.toLowerCase() !== parsed.data.repo.toLowerCase()) {
                return c.json({ error: 'This retry has expired or no longer matches — start the submission over' }, 400)
            }
            issueUrl = verification.claims.url
            // From the token, not parsed.data.assignees — the hub's own
            // original resolution, never whatever the client supplies.
            issueAssignees = verification.claims.assignees
            // Re-apply assignees too, not just the project attach (review
            // finding, tiann/hapi#2147, follow-up): the prior failure that
            // produced this retry may have been the assignee application
            // itself — it reports the same { error, url } shape as an
            // addItemToProject failure below — and this branch used to
            // assume the only thing left to do on retry was attach to the
            // project, silently and permanently dropping the assignees.
            // `gh issue edit --add-assignee` is additive (re-adding an
            // already-applied login is a no-op), so retrying unconditionally
            // here is safe even when the original failure was actually in
            // addItemToProject.
            //
            // A failure here is deliberately swallowed, not returned (cold
            // review follow-up, tiann/hapi#2147): a *persistently*
            // unassignable login — a deleted/renamed account, one without
            // repo access — would otherwise fail this exact call on every
            // single retry, permanently blocking addItemToProject below
            // and leaving the user with no way to ever get the issue onto
            // the board. The first attempt already reported the assignee
            // failure explicitly (the createIssue catch below) — a
            // retry's job is to make forward progress despite it, not keep
            // re-surfacing the same permanent error forever. Still
            // attempted every retry rather than given up on after one try,
            // in case whatever caused it resolves itself in the meantime.
            if (issueAssignees.length > 0) {
                try {
                    await actions.setAssignees({ host: board.host, url: issueUrl, isPullRequest: false }, issueAssignees, [])
                } catch (error) {
                    // Not returned — see comment above — but recorded for
                    // the success response below.
                    assigneesWarning = `Assignees could not be applied: ${error instanceof Error ? error.message : 'unknown error'}`
                }
            }
        } else {
            try {
                issueUrl = await actions.createIssue({
                    host: board.host,
                    repo: parsed.data.repo,
                    title: parsed.data.title,
                    body: issueBody,
                    labels: issueLabels,
                    assignees: issueAssignees
                })
            } catch (error) {
                // The issue itself exists even though this call failed —
                // same treatment as the addItemToProject failure below:
                // report the URL explicitly rather than inviting a retry
                // that creates a second, duplicate issue. The recovery
                // token binds this exact url+assignees to this board+repo
                // so the client's eventual retry can be trusted without
                // re-submitting either as free-form fields.
                if (error instanceof CreateIssueAssigneesFailedError) {
                    const recoveryToken = await signBoardItemRecoveryToken(jwtSecret, { boardId: board.id, repo: parsed.data.repo, url: error.url, assignees: issueAssignees })
                    return c.json({ error: `Issue created at ${error.url} but assignees could not be applied: ${error.message}`, url: error.url, recoveryToken }, 502)
                }
                return c.json({ error: error instanceof Error ? error.message : 'Failed to create issue' }, 502)
            }
        }

        try {
            await actions.addItemToProject({ host: board.host, ownerLogin: board.ownerLogin, projectNumber: board.projectNumber, issueUrl })
        } catch (error) {
            // The issue itself was created — say so explicitly rather than a
            // bare 502 that reads as "nothing happened," which would invite
            // a retry that creates a second, duplicate issue.
            const message = error instanceof Error ? error.message : 'unknown error'
            const recoveryToken = await signBoardItemRecoveryToken(jwtSecret, { boardId: board.id, repo: parsed.data.repo, url: issueUrl, assignees: issueAssignees })
            return c.json({ error: `Issue created at ${issueUrl} but could not be added to the board: ${message}`, url: issueUrl, recoveryToken }, 502)
        }

        const body: CreateBoardItemResponse = { ok: true, url: issueUrl, ...(assigneesWarning ? { warning: assigneesWarning } : {}) }
        return c.json(body)
    })

    return app
}
