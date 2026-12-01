import { Request, Response } from "express";
import logger from "@ondc/automation-logger";
import { ProtocolLifecycleError, ProtocolService } from "../services/ProtocolService";
import { asList } from "../utils/portalSessions";

const protocolService = new ProtocolService();

function isSourceBranch(value: unknown): value is string {
    return typeof value === "string" && /^(draft|release)-[^\s\x00-\x1f\x7f]+$/.test(value);
}

export const ingestSpec = async (req: Request, res: Response) => {
    try {
        const files = req.files as Record<string, Express.Multer.File[]> | undefined;
        const specFile = files?.["spec"]?.[0];
        if (!specFile) {
            res.status(400).json({ message: "Missing required field: spec" });
            return;
        }

        const { sourceBranch } = req.query;
        if (sourceBranch !== undefined && !isSourceBranch(sourceBranch)) {
            res.status(400).json({ message: "Invalid sourceBranch" });
            return;
        }

        const tableFile = files?.["validationTable"]?.[0];
        const result = await protocolService.ingestSpec(specFile.buffer, tableFile?.buffer, sourceBranch);

        if (result.skipped) {
            res.status(200).json({
                message: "Build already ingested (identical hash)",
                domain: result.domain,
                version: result.version,
            });
        } else {
            res.status(200).json({
                message: "Build ingested successfully",
                domain: result.domain,
                version: result.version,
                changes: result.changes,
            });
        }
    } catch (error: any) {
        if (error instanceof ProtocolLifecycleError) {
            res.status(error.status).json({ message: error.message });
            return;
        }

        const message = error instanceof Error ? error.message : String(error);

        if (error?.zodIssues) {
            const errors = error.zodIssues.map(
                (issue: any) => `${issue.path.join(".")}: ${issue.message}`,
            );
            logger.error("Build config validation failed", { errors });
            res.status(422).json({
                message: "Build config validation failed",
                errors,
            });
            return;
        }

        logger.error("Error ingesting spec", { message });
        res.status(500).json({
            message: "Error ingesting build",
            error: message,
        });
    }
};

export const deleteBranchSpecs = async (req: Request, res: Response) => {
    const { sourceBranch } = req.query;
    if (!isSourceBranch(sourceBranch)) {
        res.status(400).json({ message: "Invalid sourceBranch" });
        return;
    }

    try {
        res.json({ deleted: await protocolService.deleteBranchSpecs(sourceBranch) });
    } catch (error) {
        if (error instanceof ProtocolLifecycleError) {
            res.status(error.status).json({ message: error.message });
            return;
        }
        logger.error("Error deleting branch specs", { sourceBranch, error });
        res.status(500).json({ message: "Error deleting branch specs" });
    }
};

export const getSpec = async (req: Request, res: Response) => {
    try {
        const { domain, version } = req.params;
        if (!domain || !version) {
            res.status(400).json({
                message: "domain and version are required",
            });
            return;
        }

        const include =
            typeof req.query.include === "string"
                ? req.query.include.split(",")
                : undefined;

        const result = await protocolService.getSpec({
            domain,
            version,
            include,
            usecase: req.query.usecase as string | undefined,
            flowId: req.query.flowId as string | undefined,
            tag: req.query.tag as string | undefined,
            docSlug: req.query.docSlug as string | undefined,
        });

        if (result.meta === null && !include) {
            res.status(404).json({ message: "Spec not found" });
            return;
        }

        res.json(result);
    } catch (error) {
        logger.error("Error fetching spec", error);
        res.status(500).json({ message: "Error fetching spec", error });
    }
};

export const listFlows = async (req: Request, res: Response) => {
    try {
        const flows = await protocolService.listFlows({
            domains: asList(req.query.domain),
            versions: asList(req.query.version),
            usecases: asList(req.query.usecase),
            flowIds: asList(req.query.flowId),
            tags: asList(req.query.tag),
            tagMatch: req.query.tagMatch === "all" ? "all" : "any",
            actions: asList(req.query.action),
            q: typeof req.query.q === "string" ? req.query.q : undefined,
        });
        res.json({ flows });
    } catch (error) {
        logger.error("Error listing flows", error);
        res.status(500).json({ message: "Error listing flows" });
    }
};

export const getBuilds = async (_req: Request, res: Response) => {
    try {
        const result = await protocolService.getBuilds();
        res.json(result);
    } catch (error) {
        logger.error("Error fetching builds", error);
        res.status(500).json({ message: "Error fetching builds", error });
    }
};
