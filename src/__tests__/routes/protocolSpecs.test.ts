import { COLLECTIONS, VALIDATION_TABLE_COLLECTION } from "@ondc/build-tools";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { getDb } from "../../utils/mongoClient";
import { useApi } from "../helpers/api";

const api = useApi();
const domain = "ONDC:FIS12";
const sourceBranch = "draft-fis12/test";
const query = `/protocol-specs/specs?sourceBranch=${encodeURIComponent(sourceBranch)}`;

function ingest(version: string, branch?: string) {
    const build = {
        openapi: "3.0.0",
        info: { domain, version, "x-usecases": ["Test"], "x-reporting": true },
        security: [],
        paths: {},
        "x-attributes": [],
        "x-validations": {},
        "x-errorcodes": { code: [] },
        "x-supported-actions": { supportedActions: {}, apiProperties: {} },
        "x-flows": [],
        "x-docs": { overview: "Test docs" },
    };
    return api.post("/protocol-specs/specs")
        .query(branch ? { sourceBranch: branch } : {})
        .attach("spec", gzipSync(JSON.stringify(build)), "build.yaml.gz")
        .attach("validationTable", gzipSync("{}"), "raw_table.json.gz");
}

it("deletes all ingested data for the exact branch and is safe to retry", async () => {
    const scope = { domain, version: "1.0.0" };
    await ingest(scope.version, sourceBranch).expect(200);
    await ingest("2.0.0", "draft-fis12/other").expect(200);
    await ingest("3.0.0").expect(200);

    const db = getDb();
    await db.collection(COLLECTIONS.FLOWS).insertOne({ ...scope, flowId: "test" });
    await db.collection(COLLECTIONS.ATTRIBUTES).insertOne({ ...scope, useCaseId: "test" });
    await db.collection(COLLECTIONS.CHANGELOG).insertMany([
        { domain, fromVersion: "0.0.0", toVersion: scope.version },
        { domain, fromVersion: scope.version, toVersion: "2.0.0" },
        { domain, fromVersion: "2.0.0", toVersion: "3.0.0" },
    ]);

    await api.raw().delete(query).expect(403);
    await api.del("/protocol-specs/specs").expect(400);
    await api.del(query).expect(200, { deleted: [scope] });
    await api.del(query).expect(200, { deleted: [] });

    const collections = [
        COLLECTIONS.META, COLLECTIONS.DOCS, COLLECTIONS.FLOWS,
        COLLECTIONS.ATTRIBUTES, COLLECTIONS.VALIDATIONS, VALIDATION_TABLE_COLLECTION,
    ];
    for (const collection of collections) {
        expect(await db.collection(collection).countDocuments(scope)).toBe(0);
    }
    expect(await db.collection(COLLECTIONS.CHANGELOG).countDocuments({ domain })).toBe(1);
    await api.get(`/protocol-specs/specs/${domain}/1.0.0`).expect(404);
    await api.get(`/protocol-specs/specs/${domain}/2.0.0`).expect(200);
    await api.get(`/protocol-specs/specs/${domain}/3.0.0`).expect(200);
});

it("claims an existing build on identical re-ingestion and prevents cross-branch writes", async () => {
    const version = "1.0.0";
    await ingest(version).expect(200);
    const adopted = await ingest(version, sourceBranch).expect(200);
    expect(adopted.body.message).toMatch(/identical hash/);
    await ingest(version, "release-other").expect(409);
    await api.del("/protocol-specs/specs?sourceBranch=release-other").expect(200, { deleted: [] });
    await api.del(query).expect(200, { deleted: [{ domain, version }] });
    await ingest(version, "release-other").expect(200);
});
