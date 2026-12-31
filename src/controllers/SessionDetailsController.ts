import { Request, Response } from "express";
import { SessionDetailsRepository } from "../repositories/SessionDetailsRepository";
import { PayloadRepository } from "../repositories/PayloadRepository";
import logger from "@ondc/automation-logger";
import { SessionDetailsService } from "../services/SessionDetailsService";
import { SessionDetails } from "../entity/SessionDetails";
import { SessionType } from "../entity/ActionEnums";
import { UserService } from "../services/UserService";
import { UserRepository } from "../repositories/UserRepository";
import { ReportService } from "../services/ReportService";
import { ReportRepository } from "../repositories/ReportRepository";
import {
  hasSessionFilterParams,
  parseExportColumns,
  parseSessionQuery,
} from "../utils/sessionFilters";
import { parseNpQuery } from "../utils/npFilters";
import { parsePortalSessionQuery } from "../utils/portalSessions";
import {
  PARTICIPANT_CSV_HEADERS,
  participantCsvValues,
} from "../utils/participantCsv";
import { csvRow, pluck } from "../utils/csv";

// Instantiate repositories and service
const sessionRepo = new SessionDetailsRepository();
const payloadRepo = new PayloadRepository();
const userRepo = new UserRepository()
const reportRepo = new ReportRepository();
const reportService = new ReportService(reportRepo);
const sessionDetailsService = new SessionDetailsService(
  sessionRepo,
  payloadRepo
);
const userService = new UserService(userRepo)

/**
 * Fetch sessions.
 *
 * Two modes, chosen by whether the caller supplied any recognised filter param:
 *
 *   GET /api/sessions/                  → bare unbounded array (legacy contract
 *                                         the automation stack depends on)
 *   GET /api/sessions/?page=1&domain=x  → { data, total, page, limit, totalPages }
 *
 * Keeping both on one route means existing callers need no change while the
 * dashboard gets real pagination.
 */
export const getAllSessions = async (req: Request, res: Response) => {
  if (!hasSessionFilterParams(req.query)) {
    try {
      logger.info("Fetching all sessions");
      const sessions = await sessionDetailsService.getAllSessions();
      res.json(sessions);
    } catch (error) {
      logger.error("Error retrieving sessions", error);
      res.status(500).send("Error retrieving sessions");
    }
    return;
  }

  const parsed = parseSessionQuery(req.query);
  if (parsed.errors.length > 0) {
    res.status(400).json({ error: true, messages: parsed.errors });
    return;
  }

  try {
    logger.info("Fetching filtered sessions", { query: req.query });
    const result = await sessionDetailsService.getFilteredSessions(parsed);
    res.json(result);
  } catch (error) {
    logger.error("Error retrieving filtered sessions", error);
    res.status(500).json({ error: true, message: "Error retrieving sessions" });
  }
};

/**
 * KPI totals and breakdowns for the filtered set.
 * GET /api/sessions/stats?<same filters as the list>
 */
export const getSessionStats = async (req: Request, res: Response) => {
  const parsed = parseSessionQuery(req.query);
  if (parsed.errors.length > 0) {
    res.status(400).json({ error: true, messages: parsed.errors });
    return;
  }

  try {
    const stats = await sessionDetailsService.getSessionStats(parsed);
    res.json(stats);
  } catch (error) {
    logger.error("Error aggregating session stats", error);
    res.status(500).json({ error: true, message: "Error aggregating stats" });
  }
};

/**
 * Distinct values for the filter dropdowns.
 * GET /api/sessions/facets?<same filters as the list>
 */
export const getSessionFacets = async (req: Request, res: Response) => {
  const parsed = parseSessionQuery(req.query);
  if (parsed.errors.length > 0) {
    res.status(400).json({ error: true, messages: parsed.errors });
    return;
  }

  try {
    const facets = await sessionDetailsService.getSessionFacets(parsed);
    res.json(facets);
  } catch (error) {
    logger.error("Error aggregating session facets", error);
    res.status(500).json({ error: true, message: "Error aggregating facets" });
  }
};

/**
 * One row per Network Participant, keyed by the host of its subscriber URL.
 * GET /api/sessions/participants?<filters>
 */
export const getParticipants = async (req: Request, res: Response) => {
  const parsed = parseNpQuery(req.query);
  if (parsed.errors.length > 0) {
    res.status(400).json({ error: true, messages: parsed.errors });
    return;
  }

  try {
    const participants = await sessionDetailsService.getParticipants(parsed);
    res.json(participants);
  } catch (error) {
    logger.error("Error aggregating participants", error);
    res
      .status(500)
      .json({ error: true, message: "Error aggregating participants" });
  }
};

/**
 * One participant, with the sessions and flow verdicts behind its totals.
 * GET /api/sessions/participants/:host?<filters>
 */
export const getParticipantDetail = async (req: Request, res: Response) => {
  const parsed = parseNpQuery(req.query);
  if (parsed.errors.length > 0) {
    res.status(400).json({ error: true, messages: parsed.errors });
    return;
  }

  // The host travels as a path segment, so it arrives percent-encoded.
  const host = decodeURIComponent(req.params.host ?? "").toLowerCase();
  if (!host) {
    res.status(400).json({ error: true, messages: ["host is required"] });
    return;
  }

  try {
    const participant = await sessionDetailsService.getParticipant(
      host,
      parsed,
    );
    if (!participant) {
      res.status(404).json({ error: true, message: "Participant not found" });
      return;
    }
    res.json(participant);
  } catch (error) {
    logger.error("Error fetching participant", error);
    res
      .status(500)
      .json({ error: true, message: "Error fetching participant" });
  }
};

/**
 * Streaming CSV export of the participants table, exactly as it renders.
 * GET /api/sessions/participants/export?<filters>&tz=Asia/Kolkata
 *
 * The column set is fixed rather than caller-chosen — the point of this export
 * is "give me what I am looking at", which the Export page's column picker
 * already covers for sessions.
 *
 * Cells carry display text, not raw values, so `tz` matters: without it the
 * timestamps would silently render in the server's zone and disagree with the
 * table the user exported.
 */
export const exportParticipants = async (req: Request, res: Response) => {
  const parsed = parseNpQuery(req.query);
  if (parsed.errors.length > 0) {
    res.status(400).json({ error: true, messages: parsed.errors });
    return;
  }

  const filename = `participants-${new Date().toISOString().slice(0, 10)}.csv`;

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

  const cursor = sessionDetailsService.streamParticipants(parsed);

  try {
    res.write(csvRow(PARTICIPANT_CSV_HEADERS));

    for await (const row of cursor) {
      res.write(csvRow(participantCsvValues(row, parsed.timeZone)));
    }

    res.end();
  } catch (error) {
    logger.error("Error exporting participants", error);
    // Same reasoning as exportSessions: the headers are long gone, so a
    // truncated download is the only honest signal left.
    res.destroy(error as Error);
  } finally {
    await cursor.close();
  }
};

/**
 * Streaming CSV export of the filtered set.
 * GET /api/sessions/export?<filters>&columns=a,b,c
 *
 * Rows are written as the cursor yields them, so export size is bounded by the
 * database rather than by available memory.
 */
export const exportSessions = async (req: Request, res: Response) => {
  const parsed = parseSessionQuery(req.query);
  const { columns, errors: columnErrors } = parseExportColumns(
    req.query.columns
  );
  const errors = [...parsed.errors, ...columnErrors];

  if (errors.length > 0) {
    res.status(400).json({ error: true, messages: errors });
    return;
  }

  const filename = `sessions-${new Date().toISOString().slice(0, 10)}.csv`;

  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);

  const cursor = sessionDetailsService.streamFilteredSessions(parsed);

  try {
    res.write(csvRow([...columns]));

    for await (const doc of cursor) {
      res.write(csvRow(columns.map((c) => pluck(doc, c))));
    }

    res.end();
  } catch (error) {
    logger.error("Error exporting sessions", error);
    // Headers are already sent by this point, so there is no way to turn this
    // into a clean 500 — destroy the response so the client sees a truncated
    // download rather than silently trusting a partial file.
    res.destroy(error as Error);
  } finally {
    await cursor.close();
  }
};

/**
 * Fetch session by sessionId
 */
export const getSessionById = async (req: Request, res: Response) => {
  const { sessionId } = req.params;
  try {
    logger.info(`Fetching session with ID: ${sessionId}`);
    const session = await sessionDetailsService.getSessionById(sessionId);
    if (session) {
      res.json(session);
    } else {
      logger.warning(`Session not found with ID: ${sessionId}`);
      res.status(404).send("Session not found");
    }
  } catch (error) {
    logger.error(`Error retrieving session with ID: ${sessionId}`, error);
    res.status(400).send("Error retrieving session");
  }
};

/**
 * Check if a session exists
 */
export const checkSessionById = async (req: Request, res: Response) => {
  const { sessionId } = req.params;
  try {
    logger.info(`Checking existence of session ID: ${sessionId}`);
    const exists = await sessionDetailsService.checkSessionById(sessionId);
    res.json(exists);
  } catch (error) {
    logger.error(`Error checking session ID: ${sessionId}`, error);
    res.status(400).send("Error checking session");
  }
};

/**
 * What a session covers, for the NP Portal API: its organisation and build.
 */
export const getSessionScope = async (req: Request, res: Response) => {
  const { sessionId } = req.params;
  try {
    const scope = await sessionDetailsService.getSessionScope(sessionId);
    if (!scope) {
      res.status(404).send("Session not found");
      return;
    }
    res.json(scope);
  } catch (error) {
    logger.error(`Error fetching scope of session ID: ${sessionId}`, error);
    res.status(500).send("Error fetching session scope");
  }
};

/** One organisation's sessions, for the NP Portal API */
export const getPortalSessions = async (req: Request, res: Response) => {
  const { orgId } = req.params;
  try {
    res.json(
      await sessionDetailsService.listPortalSessions(
        orgId,
        parsePortalSessionQuery(req.query)
      )
    );
  } catch (error) {
    logger.error(`Error listing sessions of organisation: ${orgId}`, error);
    res.status(500).send("Error listing sessions");
  }
};

/** One session of an organisation, for the NP Portal API */
export const getPortalSession = async (req: Request, res: Response) => {
  const { orgId, sessionId } = req.params;
  try {
    const session = await sessionDetailsService.getPortalSession(orgId, sessionId);
    if (!session) {
      res.status(404).send("Session not found");
      return;
    }
    res.json(session);
  } catch (error) {
    logger.error(`Error fetching session ID: ${sessionId}`, error);
    res.status(500).send("Error fetching session");
  }
};

/** Saves a session's settings and what changed, for the NP Portal API */
export const saveSessionSettings = async (req: Request, res: Response) => {
  const { sessionId } = req.params;
  const { settings, changedBy, changes } = req.body;
  if (!settings || typeof settings !== "object") {
    res.status(400).send("settings is required");
    return;
  }
  try {
    const saved = await sessionDetailsService.saveSessionSettings(
      sessionId,
      settings,
      changedBy,
      Array.isArray(changes) ? changes : []
    );
    if (!saved) {
      res.status(404).send("Session not found");
      return;
    }
    res.status(204).send();
  } catch (error) {
    logger.error(`Error saving settings of session ID: ${sessionId}`, error);
    res.status(500).send("Error saving settings");
  }
};

/**
 * Create a new session
 */
export const createSession = async (req: Request, res: Response) => {
  try {
    const sessionData: Partial<InstanceType<typeof SessionDetails>> = req.body;
    logger.info("Creating a new session", { sessionData });
    const createdSession = await sessionDetailsService.createSession(
      sessionData
    );

    if (sessionData?.userId && sessionData?.sessionId) {
      await userService.addSessionToUser(sessionData?.userId, sessionData?.sessionId)
    }

    res.status(201).json(createdSession);
  } catch (error: any) {
    logger.error("Error creating session", error);
    res.status(400).send(error.message || "Error creating session");
  }
};

/**
 * Update a session
 */
export const updateSession = async (req: Request, res: Response) => {
  const { sessionId } = req.params;
  const updatedData = req.body;
  try {
    logger.info(`Updating session with ID: ${sessionId}`, { updatedData });
    const updatedSession = await sessionDetailsService.updateSession(
      sessionId,
      updatedData
    );
    res.json(updatedSession);
  } catch (error: any) {
    logger.error(`Error updating session ID: ${sessionId}`, error);
    res.status(404).send(error.message || "Session not found");
  }
};

/**
 * Delete a session
 */
export const deleteSession = async (req: Request, res: Response) => {
  const { sessionId } = req.params;
  try {
    logger.info(`Deleting session with ID: ${sessionId}`);
    await sessionDetailsService.deleteSession(sessionId);
    res.status(204).send();
  } catch (error) {
    logger.error(`Error deleting session ID: ${sessionId}`, error);
    res.status(404).send("Session not found");
  }
};

/**
 * Create a payload for a session
 */
export const createPayloadForSession = async (req: Request, res: Response) => {
  try {
    // apiList is the recorder's step list for the session API; it is not part of the saved payload.
    const { sessionDetails, apiList, ...rest } = req.body;
    const payloadData = {
      ...rest,
      sessionId: sessionDetails?.sessionId || null, // safely extract sessionId
    };
    logger.info("Creating payload for session", { payloadData });
    const newPayload = await payloadRepo.create(payloadData);
    res.status(201).json(newPayload);
    // After the reply, so a failure here can never affect the saved message.
    sessionDetailsService
      .recordMessageActivity(payloadData.sessionId, newPayload, apiList)
      .catch((error) =>
        logger.error(`Error updating activity of session ${payloadData.sessionId}`, error)
      );
  } catch (error: any) {
    logger.error("Error creating payload", error);
    res.status(400).send(error.message || "Error creating payload");
  }
};

/**
 * Get payloads by sessionId
 */
export const getPayloadBySessionId = async (req: Request, res: Response) => {
  const { sessionId } = req.params;
  try {
    logger.info(`Fetching payloads for session ID: ${sessionId}`);
    const payloadDetails = await sessionDetailsService.getPayloadDetails(
      sessionId
    );
    res.json(payloadDetails);
  } catch (error: any) {
    logger.error(`Error fetching payloads for session ID: ${sessionId}`, error);
    res.status(404).send(error.message || "Error retrieving payloads");
  }
};

/**
 * Update flow status in a session
 */
export const updateFlow = async (req: Request, res: Response): Promise<void> => {
  const { sessionId } = req.params;
  const { flow } = req.body;

  if (!flow || !flow?.id) {
    res.status(400).send("flow is required with id");
    return; // ✅ ensure it exits cleanly
  }

  try {
    logger.info(`Updating flow ${flow.id} status in session ${sessionId}`);
    const updatedSession = await sessionDetailsService.updateFlowInSession(sessionId, flow.id, flow);

    if (!updatedSession) {
      res.status(404).send("Flow or session not found");
      return;
    }

    res.json(updatedSession);
  } catch (error: any) {
    logger.error(`Error updating flow ${flow.id} in session ${sessionId}`, error);
    res.status(500).send(error.message || "Error updating flow status");
  }
};


/**
 * Add a new flow to the session
 */
export const addFlowToSession = async (req: Request, res: Response): Promise<void> => {
  const { sessionId } = req.params;
  const { id, status, payloads } = req.body;

  if (!id || !status) {
    res.status(400).send("Flow id and status are required");
    return
  }

  try {
    logger.info(`Adding new flow to session ${sessionId}`);
    const updatedSession = await sessionDetailsService.addFlowToSession(sessionId, { id, status, payloads });

    if (!updatedSession) {
      res.status(400).send("Session not found");
      return
    }

    res.json(updatedSession);
  } catch (error: any) {
    logger.error(`Error adding flow to session ${sessionId}`, error);
    res.status(500).send(error.message || "Error adding flow to session");
  }
}
export const getSessionsByNp = async (req: Request, res: Response) => {
  const {np_type,np_id,domain,version} = req.query;

  if (!np_type || !np_id) {
    logger.warning("Missing npType or npId in query params");
    res.status(400).send("Missing npType or npId query parameters");
    return;
  }

  try {
    logger.info(`Fetching sessions for np_type=${np_type}, np_id=${np_id}`);
    const sessions = await sessionDetailsService.getSessionsByNp(
      np_type as string,
      np_id as string,
      domain as string,
      version as string
    );

    if (!sessions || sessions.length === 0) {
      logger.info(`No sessions found for np_type=${np_type}, np_id=${np_id}`);
      res.json({ sessions: [] });
      return;
    }

    // For each session, call reportService.hasReportForTestId individually (prefixed with PW_)
    const sessionsResponse = await Promise.all(
      sessions.map(async (s: any) => {
        const sessionId = s.sessionId ?? s.session_id ?? null;

        const createdAt =
          s.createdAt instanceof Date
            ? s.createdAt.toISOString()
            : typeof s.createdAt === "string"
              ? new Date(s.createdAt).toISOString()
              : null;

        const prefixedTestId = `PW_${sessionId}`;

        let reportExists = false;
        try {
          // Individual check per session (no bulk)
          logger.info("Finding report for testId", { testId: prefixedTestId });
          reportExists = await reportService.hasReportForTestId(prefixedTestId);
        } catch (err) {
          // Best-effort: log and default to false so we don't fail entire response
          logger.error(
            `Error checking report existence for testId=${prefixedTestId}`,
            err
          );
          reportExists = false;
        }

        return {
          sessionId,
          reportExists,
          createdAt,
          domain: s.domain ?? null,
          version: s.version ?? null,
          usecaseId: s.usecaseId ?? null,
          userId: s.userId ?? null,
          flows: s.flows ?? [],
          flowSummary: s.flowSummary ?? null,
          flowMap: s.flowMap ?? null,
        };
      })
    );

    res.json({ sessions: sessionsResponse });
  } catch (error: any) {
    logger.error(
      `Error fetching sessions for np_type=${np_type}, np_id=${np_id}`,
      error
    );
    res.status(500).send(error.message || "Error retrieving session IDs");
  }
};

/**
 * Get all distinct subscriber URLs (npId) for a given userId
 */
export const getSubscriberUrlsByUserId = async (req: Request, res: Response) => {
  const { userId } = req.params;

  if (!userId) {
    res.status(400).send("userId is required");
    return;
  }

  try {
    logger.info(`Fetching subscriber URLs for userId=${userId}`);
    const subscriberUrls = await sessionDetailsService.getSubscriberUrlsByUserId(userId);
    res.json({ subscriberUrls });
  } catch (error: any) {
    logger.error(`Error fetching subscriber URLs for userId=${userId}`, error);
    res.status(500).send(error.message || "Error retrieving subscriber URLs");
  }
};

/**
 * Upsert a session — create if not exists, update fields if it does
 * POST /api/sessions/upsert
 * Body: { sessionId, userId?, orgId?, npType, npId?, domain?, version?, usecaseId?, sessionType?, compliance? }
 * sessionType applies only when the session is created; compliance replaces the stored value.
 */
export const upsertSession = async (req: Request, res: Response) => {
  const { sessionId, userId, orgId, npType, npId, domain, version, usecaseId,flowMap, settings, sessionType, compliance } = req.body;

  if (!sessionId || !npType) {
    res.status(400).json({ error: true, message: "sessionId and npType are required" });
    return;
  }
  if (sessionType !== undefined && !Object.values(SessionType).includes(sessionType)) {
    res.status(400).json({
      error: true,
      message: `sessionType must be one of ${Object.values(SessionType).join(", ")}`,
    });
    return;
  }
  if (
    compliance !== undefined &&
    (compliance === null || typeof compliance !== "object" || Array.isArray(compliance))
  ) {
    res.status(400).json({ error: true, message: "compliance must be an object" });
    return;
  }

  try {
    logger.info(`Upserting session: ${sessionId}`);
    const result = await sessionDetailsService.upsertSession(sessionId, {
      userId,
      orgId,
      npType,
      npId,
      domain,
      version,
      usecaseId,
      flowMap,
      settings,
      sessionType,
      compliance
    });

    if (userId && sessionId) {
      userService.addSessionToUser(userId, sessionId).catch((err) =>
        logger.error(`Failed to link session ${sessionId} to user ${userId}`, err)
      );
    }

    res.status(200).json(result);
  } catch (error: any) {
    logger.error(`Error upserting session ${sessionId}`, error);
    res.status(500).json({ error: true, message: error.message || "Error upserting session" });
  }
};

/**
 * Save flow_summary and flowMap (pass/fail per flow) after report generation
 * POST /api/sessions/:sessionId/analytics
 * Body: { flowSummary: {...}, flowMap: { flowId: "PASS"|"FAIL" } }
 */
export const saveSessionAnalytics = async (req: Request, res: Response) => {
  const { sessionId } = req.params;
  const { flowSummary, flowMap } = req.body;

  if (!sessionId) {
    res.status(400).json({ error: true, message: "sessionId is required" });
    return;
  }
  if (!flowSummary || !flowMap) {
    res.status(400).json({ error: true, message: "flowSummary and flowMap are required" });
    return;
  }

  try {
    logger.info(`Saving analytics for sessionId=${sessionId}`);
    await sessionDetailsService.saveSessionAnalytics(sessionId, flowSummary, flowMap);
    res.json({ success: true, message: "Analytics saved" });
  } catch (error: any) {
    logger.error(`Error saving analytics for sessionId=${sessionId}`, error);
    res.status(500).json({ error: true, message: error.message || "Error saving analytics" });
  }
};
