export class GetImsTokenResult {
    /**
     * The token to use for requests to the IMS in the name of the IMS user, or null if none is available.
     * Use it as `Authorization: Bearer <token>` (Gitea personal access tokens also accept `token <token>`).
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
}
