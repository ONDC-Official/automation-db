import { Request, Response } from "express";
import { ReportService } from "../services/ReportService";
import { ReportRepository } from "../repositories/ReportRepository";
import { IReport } from "../entity/Reports";
import path from "path";
import fsPromise from "fs/promises";
import generator from "mochawesome-report-generator";
import logger from "@ondc/automation-logger";
import {
  hasReportFilterParams,
  parseReportQuery,
} from "../utils/reportFilters";


const reportDir = path.resolve(__dirname, "../output");
const reportService = new ReportService(new ReportRepository());

export const createReport = async (
  req: Request,
  res: Response
): Promise<void> => {
  const { testId } = req.params;
  const userId = req.query?.userId as string | undefined;
  const { data, flow_summary, total_tests: bodyTotalTests, passed_tests: bodyPassedTests } = req.body;
  if (!data) {
    res.status(400).json({ error: "Missing 'data' in request body" });
    return;
  }
  try {
    logger.info(`Received report for testId: ${testId},flow_summary:${JSON.stringify(flow_summary)}, data:${JSON.stringify(req.body)}`);

    // Own service sends pre-rendered HTML as a data URI; Pramaan sends mochawesome JSON.
    // Skip generator.create() when the report is already rendered.
    const isPreRenderedHTML = typeof data === "string" && data.startsWith("data:text/html;base64,");

    let base64Report: string;
    if (isPreRenderedHTML) {
      base64Report = data;
    } else {
      await generator.create(data, {
        reportDir: reportDir,
        reportTitle: `Pramaan Test Report ID: ${testId} generated at: ${JSON.stringify(
          new Date(Date.now())
        )}`,
        reportPageTitle: `${testId}_report`,
        reportFilename: `${testId}_report`,
        overwrite: true,
        inlineAssets: true,
      });
      const reportPath = path.join(reportDir, `${testId}_report.html`);
      const reportContent = await fsPromise.readFile(reportPath, "utf-8");
      base64Report = `data:text/html;base64,${Buffer.from(reportContent).toString("base64")}`;
    }

    // 1️⃣ Check if report exists
    const exists = await reportService.hasReportForTestId(testId);

    // 2️⃣ If exists → update
    if (exists) {
      const meta = await reportService.getReportMetaByTestId(testId);

      if (!meta) {
        res.status(500).json({ error: "Report metadata not found" });
        return;
      }

      const updatedReport = await reportService.updateReport(
        meta.id.toString(),
        { data: base64Report, flow_summary }
      );

      res.status(200).json(updatedReport);
      return;
    }

    // 3️⃣ Else → create
    const report = await reportService.createReport({
      test_id: testId,
      data: base64Report,
      ...(userId && { user_id: userId }),
      total_tests: isPreRenderedHTML ? bodyTotalTests : data?.stats?.tests,
      passed_tests: isPreRenderedHTML ? bodyPassedTests : data?.stats?.passes,
      ...(flow_summary && { flow_summary }),
    });

    res.status(201).json(report);
  } catch (error) {
    logger.error("Error creating/updating report", error);
    res.status(500).json({ error: "Failed to create/update report" });
  }
};

/**
 * Fetch reports.
 *
 * Same opt-in shape as GET /api/sessions/: a bare call keeps returning the
 * legacy unbounded array, while any recognised filter/pagination param switches
 * to { data, total, page, limit, totalPages } with each report joined to its
 * session via the test_id = "PW_" + sessionId convention.
 */
export const getAllReports = async (req: Request, res: Response): Promise<void> => {
  if (!hasReportFilterParams(req.query)) {
    try {
      const reports = await reportService.getAllReports();
      res.json(reports);
    } catch (error) {
      logger.error("Error fetching all reports", error);
      res.status(500).json({ error: "Failed to fetch reports" });
    }
    return;
  }

  const parsed = parseReportQuery(req.query);
  if (parsed.errors.length > 0) {
    res.status(400).json({ error: true, messages: parsed.errors });
    return;
  }

  try {
    const result = await reportService.getPaginatedReports(parsed);
    res.json(result);
  } catch (error) {
    logger.error("Error fetching paginated reports", error);
    res.status(500).json({ error: "Failed to fetch reports" });
  }
};

export const getReportByTestId = async (req: Request, res: Response): Promise<void> => {
  const { testId } = req.params;

  try {
    const report = await reportService.getReportByTestId(testId);
    if (!report) {
      res.status(404).json({ error: "Report not found" });
      return;
    }

    res.json(report);
  } catch (error) {
    logger.error("Error fetching report", error);
    res.status(500).json({ error: "Failed to fetch report" });
  }
};

export const getReportsByUserId = async (
  req: Request,
  res: Response
): Promise<void> => {
  const { userId } = req.params;

  try {
    const reports = await reportService.getReportsByUserId(userId);

    if (!reports || reports.length === 0) {
      res.status(404).json({ error: "No reports found for user" });
      return;
    }

    res.json(reports);
  } catch (error) {
    logger.error("Error fetching reports by userId", error);
    res.status(500).json({ error: "Failed to fetch reports" });
  }
};

/** What the GCR endpoints return about a report; the HTML is added on fetch. */
const gcrReportBody = (report: IReport) => ({
  reportId: report.reportId,
  sessionId: report.sessionId,
  kind: report.kind,
  summary: report.summary ?? null,
  createdAt: report.createdAt,
});

/**
 * Store a GCR compliance report. Unlike flow reports these are immutable:
 * a reportId is written once and a session may have many.
 * POST /report/gcr
 * Body: { reportId, sessionId, html, summary? }
 */
export const createGcrReport = async (
  req: Request,
  res: Response
): Promise<void> => {
  const { reportId, sessionId, html, summary } = req.body;
  if (
    typeof reportId !== "string" || !reportId ||
    typeof sessionId !== "string" || !sessionId ||
    typeof html !== "string" || !html
  ) {
    res.status(400).json({ error: "reportId, sessionId and html are required" });
    return;
  }
  if (
    summary !== undefined &&
    (summary === null || typeof summary !== "object" || Array.isArray(summary))
  ) {
    res.status(400).json({ error: "summary must be an object" });
    return;
  }

  try {
    if (await reportService.hasGcrReport(reportId)) {
      res.status(409).json({ error: "Report already exists" });
      return;
    }

    const report = await reportService.createGcrReport({
      reportId,
      sessionId,
      html,
      summary,
    });

    res.status(201).json(gcrReportBody(report));
  } catch (error: any) {
    // Two creates of one reportId can both pass the check above; the unique
    // index stops the second.
    if (error?.code === 11000) {
      res.status(409).json({ error: "Report already exists" });
      return;
    }
    logger.error("Error creating GCR report", error);
    res.status(500).json({ error: "Failed to create report" });
  }
};

export const getGcrReport = async (req: Request, res: Response): Promise<void> => {
  const { reportId } = req.params;

  try {
    const report = await reportService.getGcrReport(reportId);
    if (!report) {
      res.status(404).json({ error: "Report not found" });
      return;
    }

    res.json({ ...gcrReportBody(report.meta), html: report.html });
  } catch (error) {
    logger.error("Error fetching GCR report", error);
    res.status(500).json({ error: "Failed to fetch report" });
  }
};
