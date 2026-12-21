import logger from "@ondc/automation-logger";
import {
  ReportRepository,
  PaginatedReports,
} from "../repositories/ReportRepository";
import { IReport } from "../entity/Reports";
import { ParsedReportQuery } from "../utils/reportFilters";
import mongoose from "mongoose";

export class ReportService {
  constructor(private reportRepo: ReportRepository) {}

  /** Get all metadata */
  async getAllReports(): Promise<IReport[]> {
    logger.info("Fetching all reports");
    try {
      return await this.reportRepo.findAll();
    } catch (err) {
      logger.error("Error fetching all reports", err);
      throw err;
    }
  }

  /** Filtered, paginated reports joined to their session. */
  async getPaginatedReports(
    parsed: ParsedReportQuery,
  ): Promise<PaginatedReports> {
    logger.info("Fetching paginated reports", { match: parsed.match });
    try {
      return await this.reportRepo.findPaginated(parsed);
    } catch (err) {
      logger.error("Error fetching paginated reports", err);
      throw err;
    }
  }

  /** Check if a test_id already has a report */
  async hasReportForTestId(testId: string): Promise<boolean> {
    try {
      return await this.reportRepo.existsByTestId(testId);
    } catch (err) {
      logger.error("Error checking report existence", err);
      throw err;
    }
  }

  /** Get report metadata + GridFS data */
  async getReportByTestId(
    test_id: string,
  ): Promise<{ test_id: string; data: string } | null> {
    logger.info(`Fetching report for test_id=${test_id}`);

    try {
      const meta = await this.reportRepo.findByTestId(test_id);
      if (!meta || !meta.file_id) return null;

      const fileId = new mongoose.Types.ObjectId(meta.file_id.toString());
      const base64 = await this.reportRepo.fetchFromGridFS(fileId);
      return { test_id, data: base64 };
    } catch (err) {
      logger.error("Error fetching report", err);
      throw err;
    }
  }

  /** Create a new report → save data to GridFS first */
  async createReport(reportData: {
    test_id: string;
    data: string;
    user_id?: string;
    total_tests?: number;
    passed_tests?: number;
    flow_summary?: Record<string, { total: number; completed: number }>;
  }) {
    logger.info(`Creating report for test_id: ${reportData.test_id}`);

    try {
      const file_id = await this.reportRepo.saveToGridFS(
        reportData.test_id,
        reportData.data,
      );

      return await this.reportRepo.create({
        test_id: reportData.test_id,
        file_id,

        ...(reportData.user_id && {
          user_id: reportData.user_id,
        }),

        ...(reportData.total_tests !== undefined && {
          total_tests: reportData.total_tests,
        }),

        ...(reportData.passed_tests !== undefined && {
          passed_tests: reportData.passed_tests,
        }),

        ...(reportData.flow_summary && {
          flow_summary: reportData.flow_summary,
        }),
      });
    } catch (err) {
      logger.error("Error creating report", err);
      throw err;
    }
  }

  /** Check if a GCR reportId is already taken */
  async hasGcrReport(reportId: string): Promise<boolean> {
    try {
      return await this.reportRepo.existsGcrByReportId(reportId);
    } catch (err) {
      logger.error("Error checking GCR report existence", err);
      throw err;
    }
  }

  /** Create a GCR report → save HTML to GridFS first. Never overwrites. */
  async createGcrReport(reportData: {
    reportId: string;
    sessionId: string;
    html: string;
    summary?: Record<string, unknown>;
  }) {
    logger.info(`Creating GCR report: ${reportData.reportId}`);

    let file_id: mongoose.Types.ObjectId | undefined;
    try {
      file_id = await this.reportRepo.saveToGridFS(
        reportData.reportId,
        Buffer.from(reportData.html, "utf-8").toString("base64"),
      );

      // test_id is required and unique, so a GCR row carries its reportId there.
      return await this.reportRepo.create({
        test_id: reportData.reportId,
        file_id,
        kind: "GCR",
        reportId: reportData.reportId,
        sessionId: reportData.sessionId,
        ...(reportData.summary !== undefined && {
          summary: reportData.summary,
        }),
      });
    } catch (err) {
      logger.error("Error creating GCR report", err);
      // The row was not created (e.g. two requests raced on one reportId): its HTML
      // must not stay behind in GridFS.
      if (file_id) {
        await this.reportRepo
          .deleteFromGridFS(file_id)
          .catch((e) => logger.error("Could not delete the GCR report's orphaned HTML", e));
      }
      throw err;
    }
  }

  /** Get a GCR report's metadata + HTML from GridFS */
  async getGcrReport(reportId: string) {
    logger.info(`Fetching GCR report: ${reportId}`);

    try {
      const meta = await this.reportRepo.findGcrByReportId(reportId);
      if (!meta || !meta.file_id) return null;

      const fileId = new mongoose.Types.ObjectId(meta.file_id.toString());
      const dataUri = await this.reportRepo.fetchFromGridFS(fileId);
      const html = Buffer.from(
        dataUri.replace(/^data:[^;,]*;base64,/, ""),
        "base64",
      ).toString("utf-8");
      return { meta, html };
    } catch (err) {
      logger.error("Error fetching GCR report", err);
      throw err;
    }
  }

  /** Update an existing report by metadata _id (not test_id) */
  async updateReport(id: string, updatedData: { data: string; flow_summary?: Record<string, { total: number; completed: number }> }) {
    logger.info(`Updating report id: ${id}`);

    try {
      const file_id = await this.reportRepo.saveToGridFS(id, updatedData.data);

      return await this.reportRepo.update(id, {
        file_id,
        ...(updatedData.flow_summary && { flow_summary: updatedData.flow_summary }),
      });
    } catch (err) {
      logger.error("Error updating report", err);
      throw err;
    }
  }

  /** Delete metadata + file (only metadata if you didn't implement file delete) */
  async deleteReport(id: string): Promise<void> {
    logger.info(`Deleting report id=${id}`);

    try {
      await this.reportRepo.delete(id);
    } catch (err) {
      logger.error("Error deleting report", err);
      throw err;
    }
  }
  async getReportMetaByTestId(testId: string): Promise<IReport | null> {
    return this.reportRepo.findByTestId(testId);
  }
  async getReportsByUserId(userId: string) {
    return await this.reportRepo.findByUserId(userId);
  }
}
