import {
    BuildConfig,
    ingestBuild,
    COLLECTIONS,
    ingestValidationTable,
    VALIDATION_TABLE_COLLECTION,
} from "@ondc/build-tools";
import type { IngestResult } from "@ondc/build-tools";
import { randomUUID } from "crypto";
import { gunzipSync } from "zlib";
import yaml from "yaml";
import { z } from "zod";
import { getDb } from "../utils/mongoClient";

export interface UsecaseStatus {
    usecase: string;
    status: string;
}

/** Normalize a usecase label for matching (case- and separator-insensitive). */
const normalizeUsecase = (value: unknown): string =>
    String(value ?? "")
        .trim()
        .toUpperCase()
        .replace(/[_\s]+/g, " ");

/**
 * Extract `info.x-status` from a raw parsed build.yaml and align each entry's
 * usecase to the canonical `info.x-usecases` label where possible. Accepts the
 * authored shape `[{ use_case, status }]` (also tolerates `usecase`), and is
 * separator/case-insensitive so `BUSINESS_LOAN` matches `BUSINESS LOAN`.
 */
function extractUsecaseStatus(parsed: unknown): UsecaseStatus[] {
    const info = (parsed as { info?: Record<string, unknown> })?.info;
    const rawStatus = info?.["x-status"];
    if (!Array.isArray(rawStatus)) return [];

    const usecases = Array.isArray(info?.["x-usecases"])
        ? (info?.["x-usecases"] as unknown[]).map((u) => String(u))
        : [];

    return rawStatus
        .filter(
            (e): e is Record<string, unknown> =>
                !!e &&
                typeof e === "object" &&
                ((e as Record<string, unknown>).use_case != null ||
                    (e as Record<string, unknown>).usecase != null) &&
                (e as Record<string, unknown>).status != null,
        )
        .map((e) => {
            const raw = String(e.use_case ?? e.usecase);
            const canonical =
                usecases.find(
                    (u) => normalizeUsecase(u) === normalizeUsecase(raw),
                ) ?? raw;
            return { usecase: canonical, status: String(e.status) };
        });
}

export interface SpecsQuery {
    domain: string;
    version: string;
    include?: string[];
    usecase?: string;
    flowId?: string;
    tag?: string;
    docSlug?: string;
}

export interface FlowCatalogQuery {
    domains?: string[];
    versions?: string[];
    usecases?: string[];
    flowIds?: string[];
    tags?: string[];
    /** With several tags: flows having any of them (default) or all of them. */
    tagMatch?: "any" | "all";
    actions?: string[];
    /** Case-insensitive partial match on flow ID, title and description. */
    q?: string;
}

// A flow document carries mock code and examples (about 300 KB each), so the
// catalog reads only the display fields.
const FLOW_CATALOG_PROJECTION = {
    _id: 0,
    flowId: 1,
    domain: 1,
    version: 1,
    usecase: 1,
    description: 1,
    tags: 1,
    "config.meta.flowName": 1,
    "config.steps.action_id": 1,
    "config.steps.api": 1,
    "config.steps.owner": 1,
    "config.steps.description": 1,
    "config.steps.unsolicited": 1,
    "config.steps.responseFor": 1,
};

const VALID_INCLUDES = [
    "meta",
    "flows",
    "attributes",
    "docs",
    "validations",
    "changelog",
    "validationTable",
] as const;

export class ProtocolLifecycleError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

interface SpecScope {
    domain: string;
    version: string;
}

interface SpecLifecycle extends SpecScope {
    _id: string;
    sourceBranch?: string;
    lock?: string;
    lockUntil?: Date;
}

const lifecycleCollection = () => getDb().collection<SpecLifecycle>("spec_lifecycle");

async function withSpecLock<T>(
    scope: SpecScope,
    run: (entry: SpecLifecycle) => Promise<T>,
): Promise<T> {
    const lifecycle = lifecycleCollection();
    const _id = JSON.stringify([scope.domain, scope.version]);
    const lock = randomUUID();
    let entry;
    try {
        entry = await lifecycle.findOneAndUpdate(
            { _id, $or: [{ lockUntil: { $exists: false } }, { lockUntil: { $lte: new Date() } }] },
            {
                $setOnInsert: scope,
                $set: { lock, lockUntil: new Date(Date.now() + 15 * 60_000) },
            },
            { upsert: true, returnDocument: "after" },
        );
    } catch (error) {
        if (typeof error === "object" && error && "code" in error && error.code === 11000) {
            throw new ProtocolLifecycleError(503, "Specification write in progress; retry");
        }
        throw error;
    }

    if (!entry) throw new Error("Failed to acquire specification lock");
    try {
        return await run(entry);
    } finally {
        await lifecycle.updateOne({ _id, lock }, { $unset: { lock: "", lockUntil: "" } });
    }
}

export class ProtocolService {
    async ingestSpec(
        gzipBuffer: Buffer,
        tableBuffer?: Buffer,
        sourceBranch?: string,
    ): Promise<IngestResult> {
        const parsed = yaml.parse(gunzipSync(gzipBuffer).toString("utf-8"));
        const result = BuildConfig.safeParse(parsed);
        if (!result.success) {
            throw new Error(z.prettifyError(result.error));
        }

        const table = tableBuffer && yaml.parse(gunzipSync(tableBuffer).toString("utf-8"));
        const { domain, version } = result.data.info;
        const scope = { domain, version };
        return withSpecLock(scope, async (entry) => {
            if (entry.sourceBranch && entry.sourceBranch !== sourceBranch) {
                throw new ProtocolLifecycleError(409, "Specification belongs to another source branch");
            }
            if (sourceBranch && !entry.sourceBranch) {
                await lifecycleCollection().updateOne(
                    { _id: entry._id, lock: entry.lock },
                    { $set: { sourceBranch } },
                );
            }

            const db = getDb();
            let ingestResult;
            try {
                ingestResult = await ingestBuild(db, result.data);
            } catch (error) {
                // Build tools stores the hash before writing the remaining collections.
                // Clear it so a retry repairs an interrupted ingest.
                await db.collection(COLLECTIONS.META).updateOne(scope, { $unset: { buildHash: "" } });
                throw error;
            }
            // x-status is stripped by BuildConfig and omitted from the build hash.
            await db.collection(COLLECTIONS.META).updateOne(
                scope,
                { $set: { usecaseStatus: extractUsecaseStatus(parsed) } },
            );
            if (tableBuffer) {
                await ingestValidationTable(db, { ...scope, table });
            }
            return ingestResult;
        });
    }

    async deleteBranchSpecs(sourceBranch: string) {
        const lifecycle = lifecycleCollection();
        const entries = await lifecycle.find({ sourceBranch }).toArray();
        const deleted: SpecScope[] = [];

        for (const { domain, version } of entries) {
            const scope = { domain, version };
            await withSpecLock(scope, async (entry) => {
                if (entry.sourceBranch !== sourceBranch) return;

                const db = getDb();
                const collections = [
                    COLLECTIONS.FLOWS,
                    COLLECTIONS.ATTRIBUTES,
                    COLLECTIONS.DOCS,
                    COLLECTIONS.VALIDATIONS,
                    VALIDATION_TABLE_COLLECTION,
                ];
                for (const name of collections) {
                    await db.collection(name).deleteMany(scope);
                }
                await db.collection(COLLECTIONS.CHANGELOG).deleteMany({
                    domain,
                    $or: [{ fromVersion: version }, { toVersion: version }],
                });
                await db.collection(COLLECTIONS.META).deleteMany(scope);
                await lifecycle.deleteOne({ _id: entry._id, lock: entry.lock });
                deleted.push(scope);
            });
        }
        return deleted;
    }

    /** Display information for flows across every build, for the NP Portal API. */
    async listFlows(query: FlowCatalogQuery) {
        const filter: Record<string, unknown> = {};
        if (query.domains?.length) filter.domain = { $in: query.domains };
        if (query.versions?.length) filter.version = { $in: query.versions };
        if (query.usecases?.length) filter.usecase = { $in: query.usecases };
        if (query.flowIds?.length) filter.flowId = { $in: query.flowIds };
        if (query.tags?.length) {
            filter.tags = {
                [query.tagMatch === "all" ? "$all" : "$in"]: query.tags,
            };
        }
        if (query.actions?.length) {
            filter["config.steps.api"] = { $in: query.actions };
        }
        if (query.q) {
            const $regex = query.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            filter.$or = ["flowId", "config.meta.flowName", "description"].map(
                (field) => ({ [field]: { $regex, $options: "i" } }),
            );
        }
        return getDb()
            .collection(COLLECTIONS.FLOWS)
            .find(filter, { projection: FLOW_CATALOG_PROJECTION })
            .toArray();
    }

    /** The flows of one build and the `api` of each step, in order. */
    async listBuildFlows(domain: string, version: string, usecase: string) {
        const flows = await getDb()
            .collection(COLLECTIONS.FLOWS)
            .find(
                { domain, version, usecase },
                { projection: { _id: 0, flowId: 1, "config.steps.api": 1 } },
            )
            .toArray();
        return flows.map((flow) => ({
            flowId: String(flow.flowId),
            steps: ((flow.config?.steps ?? []) as { api: string }[]).map((s) => s.api),
        }));
    }

    async getSpec(query: SpecsQuery) {
        const db = getDb();
        const { domain, version } = query;
        const filter = { domain, version };

        const include = query.include?.length
            ? query.include.filter((i): i is (typeof VALID_INCLUDES)[number] =>
                  (VALID_INCLUDES as readonly string[]).includes(i),
              )
            : [...VALID_INCLUDES];

        const result: Record<string, unknown> = {};

        const tasks: Promise<void>[] = [];

        if (include.includes("meta")) {
            tasks.push(
                db
                    .collection(COLLECTIONS.META)
                    .findOne(filter, { projection: { _id: 0 } })
                    .then((doc) => {
                        result.meta = doc;
                    }),
            );
        }

        if (include.includes("flows")) {
            const flowFilter: Record<string, unknown> = { ...filter };
            if (query.usecase) flowFilter.usecase = query.usecase;
            if (query.flowId) flowFilter.flowId = query.flowId;
            if (query.tag) flowFilter.tags = query.tag;

            tasks.push(
                db
                    .collection(COLLECTIONS.FLOWS)
                    .find(flowFilter, { projection: { _id: 0 } })
                    .toArray()
                    .then((docs) => {
                        docs.sort((a, b) => {
                            const oa = (a as any).meta?.order;
                            const ob = (b as any).meta?.order;
                            const hasA = typeof oa === "number";
                            const hasB = typeof ob === "number";
                            if (hasA && hasB && oa !== ob) return oa - ob;
                            if (hasA && !hasB) return -1;
                            if (!hasA && hasB) return 1;
                            return String(a.flowId).localeCompare(String(b.flowId));
                        });
                        result.flows = docs;
                    }),
            );
        }

        if (include.includes("attributes")) {
            const attrFilter: Record<string, unknown> = { ...filter };
            if (query.usecase) attrFilter.useCaseId = query.usecase;

            tasks.push(
                db
                    .collection(COLLECTIONS.ATTRIBUTES)
                    .find(attrFilter, { projection: { _id: 0 } })
                    .toArray()
                    .then((docs) => {
                        result.attributes = docs;
                    }),
            );
        }

        if (include.includes("docs")) {
            const docFilter: Record<string, unknown> = { ...filter };
            if (query.docSlug) docFilter.slug = query.docSlug;

            tasks.push(
                db
                    .collection(COLLECTIONS.DOCS)
                    .find(docFilter, { projection: { _id: 0 } })
                    .sort({ order: 1 })
                    .toArray()
                    .then((docs) => {
                        result.docs = docs;
                    }),
            );
        }

        if (include.includes("validations")) {
            tasks.push(
                db
                    .collection(COLLECTIONS.VALIDATIONS)
                    .findOne(filter, { projection: { _id: 0 } })
                    .then((doc) => {
                        result.validations = doc;
                    }),
            );
        }

        if (include.includes("validationTable")) {
            tasks.push(
                db
                    .collection(VALIDATION_TABLE_COLLECTION)
                    .findOne(filter, { projection: { _id: 0 } })
                    .then((doc) => {
                        result.validationTable = doc;
                    }),
            );
        }

        if (include.includes("changelog")) {
            tasks.push(
                db
                    .collection(COLLECTIONS.CHANGELOG)
                    .find(
                        {
                            domain,
                            $or: [
                                { fromVersion: version },
                                { toVersion: version },
                            ],
                        },
                        { projection: { _id: 0 } },
                    )
                    .toArray()
                    .then((docs) => {
                        result.changelog = docs;
                    }),
            );
        }

        await Promise.all(tasks);
        return result;
    }

    async getBuilds() {
        const db = getDb();
        const docs = await db
            .collection(COLLECTIONS.META)
            .find(
                {},
                {
                    projection: {
                        _id: 0,
                        domain: 1,
                        version: 1,
                        usecases: 1,
                        usecaseStatus: 1,
                    },
                },
            )
            .toArray();

        // Group by domain, collect versions with their usecases
        const map = new Map<
            string,
            {
                key: string;
                usecase: string[];
                usecaseStatus: UsecaseStatus[];
            }[]
        >();
        for (const doc of docs) {
            const entry = {
                key: doc.version as string,
                usecase: (doc.usecases ?? []) as string[],
                usecaseStatus: (doc.usecaseStatus ?? []) as UsecaseStatus[],
            };
            const existing = map.get(doc.domain as string);
            if (existing) {
                existing.push(entry);
            } else {
                map.set(doc.domain as string, [entry]);
            }
        }

        return Array.from(map.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, version]) => ({ key, version }));
    }
}
