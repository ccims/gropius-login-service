import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    imsUrlsMatch,
    isImsUrlField,
    isSameImsUrl,
    normalizeBaseUrl,
    normalizeUrlForComparison,
} from "./forge-urls.js";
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

    it("rejects values that another URL parser may read differently", () => {
        for (const url of ["https://a.example\\@b.example", "https://a.exa\nmple", "https://a.example/#b"]) {
            assert.equal(normalizeUrlForComparison(url), null);
        }
    });
});

describe("isSameImsUrl", () => {
    const url = "https://jira.example.org/jira";

    it("accepts other spellings", () => {
        for (const same of [`${url}/`, "HTTPS://Jira.Example.org/jira", "https://jira.example.org:443/jira//"]) {
            assert.ok(isSameImsUrl(same, url), same);
        }
    });

    it("does not accept another instance", () => {
        for (const other of [
            "https://jira.example.org",
            "https://jira.example.org/jira/projects",
            "https://jira.example.org/jira2",
            "https://jira.example.org/Jira",
            "http://jira.example.org/jira",
            "https://jira.example.org:8443/jira",
            "https://jira.example.org.evil.example/jira",
            "https://jira.example.org@evil.example/jira",
            "",
            null,
            undefined,
        ]) {
            assert.equal(isSameImsUrl(other, url), false, String(other));
        }
        assert.equal(isSameImsUrl("no url", "no url"), false);
        assert.equal(isSameImsUrl(undefined, undefined), false);
    });

    it("is used for the URL fields only", () => {
        assert.ok(["github-url", "gitlab-api-url", "gitea-url", "jira-url", "graphql-url"].every(isImsUrlField));
        assert.ok(!["url", "name", "jira-url-2", "homepage-url"].some(isImsUrlField));
    });
});

describe("normalizeBaseUrl", () => {
    it("does not repeat the value in errors, it may contain credentials", () => {
        for (const url of ["https://user:pw-secret@host", "pw-secret", "ftp://pw-secret", "https://host?pw-secret"]) {
            assert.throws(
                () => normalizeBaseUrl(url, "baseUrl"),
                (err: any) => /^baseUrl /.test(err.message) && !err.message.includes("pw-secret"),
            );
        }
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
