/**
 * An Atlassian Cloud site an OAuth token can access
 */
export class ImsTokenCloudSite {
    /**
     * The cloud id, used in `https://api.atlassian.com/ex/jira/<id>/rest/api/...`
     *
     * @example "11111111-2222-3333-4444-555555555555"
     */
    id: string;

    /**
     * The web URL of the site
     *
     * @example "https://acme.atlassian.net"
     */
    url: string;

    /**
     * The name of the site
     */
    name: string;

    /**
     * The OAuth scopes granted for the site
     */
    scopes: string[];
}

export class GetImsTokenResult {
    /**
     * The token to use for requests to the IMS in the name of the IMS user, or null if none is available.
     * Use it as `Authorization: Bearer <token>` (Gitea personal access tokens also accept `token <token>`),
     * except if `email` is set.
     */
    token: string | null;

    /**
     * Whether the IMS user is linked to a login of the login service
     */
    isImsUserKnown: boolean;

    /**
     * Reason why no token is returned, null on success
     */
    message: string | null;

    /**
     * Kind of the token, if the strategy reports it:
     * `OAUTH` (OAuth access token, may expire; the login service refreshes it before handing it out)
     * or `PAT` (personal / API access token pasted by the user)
     *
     * @example "OAUTH"
     */
    type?: "OAUTH" | "PAT";

    /**
     * Only for Atlassian API tokens (strategy `jira-token-cloud`): the email of the account.
     * The token must then be sent with HTTP Basic authentication as `<email>:<token>`, not as Bearer.
     *
     * @example "sync-bot@example.org"
     */
    email?: string;

    /**
     * Only for Atlassian OAuth tokens (strategy `jira`): the Jira Cloud site of the IMS, i.e. the accessible sites
     * whose URL is the `jira-url` of the strategy instance. Never empty if there is a token.
     * Atlassian may list one site more than once (same `id`) with different scopes.
     */
    cloudIds?: ImsTokenCloudSite[];
}
