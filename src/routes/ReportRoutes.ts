import { Router } from "express";
import {
  createReport,
  createGcrReport,
  getGcrReport,
  getAllReports,
  getReportByTestId,
  getReportsByUserId,
} from "../controllers/ReportController";

const router = Router();

router.get("/", getAllReports);

router.get("/user/:userId", getReportsByUserId);

// Before /:testId, which would otherwise take "gcr" as a test ID.
router.post("/gcr", createGcrReport);
router.get("/gcr/:reportId", getGcrReport);

router.get("/:testId", getReportByTestId);

router.post("/:testId", createReport);

export default router;