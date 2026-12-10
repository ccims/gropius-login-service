import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { imsUrlsMatch, normalizeUrlForComparison } from "./forge-urls.js";
import { forgeImsUrlConstraints, GITEA_DESCRIPTOR, GITLAB_DESCRIPTOR } from "../strategies/forge/forge-config.js";
import { githubImsUrlConstraints } from "../strategies/github/github-config.js";

describe("normalizeUrlForComparison", () => {
    it("lower-cases scheme and host and strips trailing slashes and default ports", () => {
        assert.equal(
            normalizeUrlForComparison("HTTPS://GitLab.Example.org:443/api/v4/"),
            "https://gitlab.example.org/api/v4",
        );
        assert.equal(normalizeUrlForComparison(" https://api.github.com// "), "https://api.github.com");
    });

    it("keeps the path case and non-default ports", () => {
        assert.equal(normalizeUrlForComparison("http://host:8080/Api/V1"), "http://host:8080/Api/V1");
    });

    it("rejects non-http URLs, credentials and garbage", () => {
        assert.equal(normalizeUrlForComparison("ftp://host/api"), null);
        assert.equal(normalizeUrlForComparison("https://user:pw@host/api"), null);
        assert.equal(normalizeUrlForComparison("not a url"), null);
        assert.equal(normalizeUrlForComparison(42), null);
        assert.equal(normalizeUrlForComparison(""), null);
    });
});

describe("imsUrlsMatch", () => {
    const required = { "gitlab-api-url": "https://gitlab.example.org/api/v4" };

    it("accepts an IMS without API URL", () => {
        assert.equal(imsUrlsMatch({ "gitlab-url": "https://gitlab.example.org" }, required), true);
        assert.equal(imsUrlsMatch({ "gitlab-api-url": null }, required), true);
        assert.equal(imsUrlsMatch({ "gitlab-api-url": "" }, required), true);
    });

    it("accepts the same API URL in another spelling", () => {
        assert.equal(imsUrlsMatch({ "gitlab-api-url": "https://GITLAB.example.org/api/v4/" }, required), true);
    });

    it("rejects a foreign API URL", () => {
        assert.equal(imsUrlsMatch({ "gitlab-api-url": "https://attacker.example.com/api/v4" }, required), false);
        assert.equal(imsUrlsMatch({ "gitlab-api-url": "http://gitlab.example.org/api/v4" }, required), false);
        assert.equal(imsUrlsMatch({ "gitlab-api-url": "https://gitlab.example.org.evil/api/v4" }, required), false);
        assert.equal(imsUrlsMatch({ "gitlab-api-url": { url: "x" } }, required), false);
    });

    it("accepts anything without constraints", () => {
        assert.equal(imsUrlsMatch({ "gitlab-api-url": "https://attacker.example.com" }, null), true);
    });
});

describe("URL constraints of the strategies", () => {
    it("forge: derived and explicit API URLs", () => {
        assert.deepEqual(
            forgeImsUrlConstraints(GITLAB_DESCRIPTOR, {
                imsTemplatedFieldsFilter: { "gitlab-url": "https://gitlab.com" },
            }),
            { "gitlab-api-url": "https://gitlab.com/api/v4" },
        );
        assert.deepEqual(
            forgeImsUrlConstraints(GITEA_DESCRIPTOR, {
                baseUrl: "https://gitea.example.org",
                apiUrl: "https://api.gitea.example.org/v1",
            }),
            { "gitea-api-url": "https://api.gitea.example.org/v1" },
        );
    });

    it("github: github.com, GHES and legacy graphql-url", () => {
        assert.deepEqual(
            githubImsUrlConstraints({ imsTemplatedFieldsFilter: { "github-url": "https://github.com" } }),
            {
                "github-api-url": "https://api.github.com",
            },
        );
        assert.deepEqual(githubImsUrlConstraints({ baseUrl: "https://ghes.example.org" }), {
            "github-api-url": "https://ghes.example.org/api/v3",
        });
        assert.deepEqual(
            githubImsUrlConstraints({ imsTemplatedFieldsFilter: { "graphql-url": "https://api.github.com/graphql" } }),
            { "github-api-url": "https://api.github.com" },
        );
    });
});
