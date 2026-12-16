import { ENHANCEMENT_SOURCE, reporterIdentity } from "./identity";
import { MAX_ENHANCEMENT_IMAGES, MAX_INFORMATION_REQUEST_ANSWER_LENGTH } from "./reporter";

export interface EnhancementInformationRequestAnswerPayload {
  readonly request_id: string;
  readonly information_request_id: string;
  readonly option?: string;
  readonly answer?: string;
}

export interface EnhancementTransportClient {
  discover(): Promise<any>;
  submit(input: Record<string, unknown>): Promise<any>;
  subscribe?(input: { request_id: string; reporter_notification: Record<string, unknown> }): Promise<any>;
  list(input?: Record<string, unknown>): Promise<any>;
  lookup(input: { request_id: string; audience?: "mine" | "all" }): Promise<any>;
  releaseStatus(input: { request_id: string }): Promise<any>;
  dismiss(input: { request_id: string }): Promise<any>;
  restore(input: { request_id: string }): Promise<any>;
  dismissSucceeded(): Promise<any>;
  cancel(input: { request_id: string; reason?: string | null }): Promise<any>;
  answerInformationRequest?(input: EnhancementInformationRequestAnswerPayload): Promise<any>;
  downloadAttachment(input: { request_id: string; attachment_id: string }): Promise<{ data: Uint8Array; filename: string | null; mime_type: string; size_bytes: number }>;
}

export interface SameOriginEnhancementReporterConfig<RequestType extends Request = Request> {
  /** Server-runtime availability only; normally parsed from HANDRAIL_ENHANCEMENT_REPORTER_ENABLED. */
  readonly enabled?: boolean;
  readonly routeBasePath?: string;
  readonly apiUrl: string;
  readonly projectId: string;
  readonly capabilityId: string;
  readonly token: string;
  readonly contractVersion?: "v1";
  readonly fetch?: typeof fetch;
  /** Resolve the authenticated application's opaque Known User session for every request. */
  readonly resolveApplicationSessionToken: (request: RequestType) => string | null | undefined | Promise<string | null | undefined>;
  /** Test/custom transport seam. Production integrations normally omit it. */
  readonly createClient?: (applicationSessionToken: string) => EnhancementTransportClient;
}

const MAX_FORWARD_BODY_BYTES = 22 * 1024 * 1024;
const TRANSPORT_REQUEST_TIMEOUT_MS = 10_000;

class EnhancementTransportError extends Error {
  readonly code: string;
  readonly statusCode: number | null;

  constructor(message: string, code: string, statusCode: number | null = null, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "EnhancementTransportError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function clean(value: unknown, max = 20_000): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function transportApiUrl(value: unknown): string {
  const raw = clean(value, 2_000);
  try {
    const parsed = new URL(raw);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error();
    return parsed.toString().replace(/\/+$/u, "");
  } catch {
    throw new EnhancementTransportError(
      "The Handrail enhancement transport URL is invalid.",
      "enhancement_reporter_invalid_configuration",
      500,
    );
  }
}

function transportRequestUrl(apiUrl: string, path: string): string {
  const base = new URL(`${apiUrl}/`);
  const resolved = new URL(path.replace(/^\/+/, ""), base);
  const basePath = base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`;
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(basePath)) {
    throw new EnhancementTransportError(
      "The Handrail enhancement transport request path is invalid.",
      "enhancement_reporter_transport_scope_denied",
      500,
    );
  }
  return resolved.toString();
}

function redactTransportMessage(value: unknown, secrets: readonly string[]): string {
  let message = clean(value, 500);
  for (const secret of secrets) if (secret) message = message.split(secret).join("[REDACTED]");
  return message;
}

function parseJson(text: string): any {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function transportErrorFromResponse(response: Response, payload: any, secrets: readonly string[]): EnhancementTransportError {
  return new EnhancementTransportError(
    redactTransportMessage(payload?.error || payload?.message, secrets) || `Handrail rejected the enhancement request (${response.status}).`,
    clean(payload?.code, 120) || "enhancement_reporter_transport_http_error",
    response.status,
  );
}

function assertTransportContract(payload: any, contractVersion: "v1"): any {
  const received = clean(payload?.contract_version || payload?.request?.contract_version, 40);
  if (received !== contractVersion) {
    throw new EnhancementTransportError(
      "Handrail returned an incompatible enhancement transport response.",
      "enhancement_reporter_transport_contract_mismatch",
      502,
    );
  }
  return payload;
}

export interface EnhancementTransportConfig {
  readonly apiUrl: string;
  readonly projectId: string;
  readonly capabilityId: string;
  readonly token: string;
  readonly contractVersion?: "v1";
  readonly fetch?: typeof fetch;
}

/**
 * Create a trusted server-side transport for one already-authenticated
 * application session. The session and scoped credential are retained only by
 * the returned request-local client and are never exposed in its public shape.
 */
export function createEnhancementTransportClient(
  config: EnhancementTransportConfig,
  applicationSessionToken: string,
): EnhancementTransportClient {
  const apiUrl = transportApiUrl(config.apiUrl);
  const contractVersion = config.contractVersion || "v1";
  const token = clean(config.token, 8_192);
  const projectId = clean(config.projectId, 160);
  const capabilityId = clean(config.capabilityId, 160);
  const fetchImpl = config.fetch || globalThis.fetch;
  if (!token || !projectId || !capabilityId || typeof fetchImpl !== "function") {
    throw new EnhancementTransportError(
      "The Handrail enhancement transport server configuration is incomplete.",
      "enhancement_reporter_invalid_configuration",
      500,
    );
  }

  const headers = (body: boolean, idempotencyKey?: string): Record<string, string> => ({
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "x-handrail-api-contract-version": contractVersion,
    "x-handrail-application-session": applicationSessionToken,
    ...(body ? { "content-type": "application/json" } : {}),
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
  });
  const perform = async (path: string, init: RequestInit): Promise<Response> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TRANSPORT_REQUEST_TIMEOUT_MS);
    try {
      return await fetchImpl(transportRequestUrl(apiUrl, path), { ...init, signal: controller.signal });
    } catch (error) {
      if (error instanceof EnhancementTransportError) throw error;
      throw new EnhancementTransportError(
        error instanceof Error && error.name === "AbortError"
          ? "The Handrail enhancement transport request timed out."
          : "The Handrail enhancement transport request failed.",
        error instanceof Error && error.name === "AbortError"
          ? "enhancement_reporter_transport_timeout"
          : "enhancement_reporter_transport_network_error",
        502,
        error,
      );
    } finally {
      clearTimeout(timeout);
    }
  };
  const request = async (
    path: string,
    { method = "GET", payload, idempotencyKey }: { method?: string; payload?: unknown; idempotencyKey?: string } = {},
  ): Promise<any> => {
    const hasBody = payload !== undefined;
    const response = await perform(path, {
      method,
      headers: headers(hasBody, idempotencyKey),
      ...(hasBody ? { body: JSON.stringify(payload) } : {}),
    });
    const body = parseJson(await response.text());
    if (!response.ok) throw transportErrorFromResponse(response, body, [token, applicationSessionToken]);
    return assertTransportContract(body, contractVersion);
  };

  return Object.freeze({
    discover: () => request("discovery"),
    submit: (input: Record<string, unknown>) => request("requests", {
      method: "POST",
      payload: input,
      idempotencyKey: clean(input.idempotency_key, 255) || undefined,
    }),
    subscribe: ({ request_id, reporter_notification }: {
      request_id: string;
      reporter_notification: Record<string, unknown>;
    }) => request(
      `requests/${encodeURIComponent(request_id)}/subscription`,
      { method: "POST", payload: { reporter_notification } },
    ),
    list: (input: Record<string, unknown> = {}) => {
      const query = new URLSearchParams();
      if (input.submission_kind) query.set("submission_kind", String(input.submission_kind));
      if (input.limit != null) query.set("limit", String(input.limit));
      if (input.offset != null) query.set("offset", String(input.offset));
      if (input.search) query.set("search", String(input.search));
      if (input.status_group || input.statusGroup) query.set("status_group", String(input.status_group || input.statusGroup));
      if (input.sort) query.set("sort", String(input.sort));
      if (input.visibility) query.set("visibility", String(input.visibility));
      if (input.audience === "all") query.set("audience", "all");
      return request(`requests${query.size ? `?${query.toString()}` : ""}`);
    },
    lookup: ({ request_id, audience }: { request_id: string; audience?: "mine" | "all" }) => request(`requests/${encodeURIComponent(request_id)}${audience === "all" ? "?audience=all" : ""}`),
    releaseStatus: ({ request_id }: { request_id: string }) => request(`requests/${encodeURIComponent(request_id)}/release-status`),
    dismiss: ({ request_id }: { request_id: string }) => request(`requests/${encodeURIComponent(request_id)}/dismiss`, { method: "POST", payload: {} }),
    restore: ({ request_id }: { request_id: string }) => request(`requests/${encodeURIComponent(request_id)}/dismiss`, { method: "DELETE" }),
    dismissSucceeded: () => request("requests/dismiss-succeeded", { method: "POST", payload: {} }),
    cancel: ({ request_id, reason }: { request_id: string; reason?: string | null }) => request(`requests/${encodeURIComponent(request_id)}/cancel`, { method: "POST", payload: { reason: reason || null } }),
    answerInformationRequest: ({ request_id, ...answer }: EnhancementInformationRequestAnswerPayload) => request(
      `requests/${encodeURIComponent(request_id)}/clarifications`,
      { method: "POST", payload: informationRequestAnswerBody(answer) },
    ),
    async downloadAttachment({ request_id, attachment_id }: { request_id: string; attachment_id: string }) {
      const response = await perform(`requests/${encodeURIComponent(request_id)}/attachments/${encodeURIComponent(attachment_id)}`, {
        method: "GET",
        headers: headers(false),
      });
      if (!response.ok) {
        const body = parseJson(await response.text());
        throw transportErrorFromResponse(response, body, [token, applicationSessionToken]);
      }
      const data = new Uint8Array(await response.arrayBuffer());
      const disposition = response.headers.get("content-disposition") || "";
      return {
        data,
        filename: disposition.match(/filename="([^"]*)"/iu)?.[1] || null,
        mime_type: response.headers.get("content-type") || "application/octet-stream",
        size_bytes: data.byteLength,
      };
    },
  });
}

export type EnhancementSessionTokenResolver<RequestContext> = (
  request: RequestContext,
) => string | null | undefined | Promise<string | null | undefined>;

export interface RequestScopedEnhancementReporterConfig<RequestContext>
  extends EnhancementTransportConfig {
  readonly resolveApplicationSessionToken: EnhancementSessionTokenResolver<RequestContext>;
}

export interface RequestScopedEnhancementReporterFactory<RequestContext> {
  forRequest(request: RequestContext): Promise<EnhancementTransportClient>;
}

/**
 * Build request-local enhancement transports without mounting a browser proxy.
 * This is intended for trusted server adapters such as the Handrail MCP
 * connector. Missing sessions fail closed; static or caller-selected user IDs
 * are not supported.
 */
export function createRequestScopedEnhancementReporter<RequestContext>(
  config: RequestScopedEnhancementReporterConfig<RequestContext>,
): RequestScopedEnhancementReporterFactory<RequestContext> {
  if (typeof config.resolveApplicationSessionToken !== "function") {
    throw new EnhancementTransportError(
      "An authenticated application session resolver is required.",
      "enhancement_user_authentication_required",
      401,
    );
  }
  return Object.freeze({
    async forRequest(request: RequestContext) {
      const sessionToken = clean(
        await config.resolveApplicationSessionToken(request),
        8_192,
      );
      if (!sessionToken) {
        throw new EnhancementTransportError(
          "An authenticated application user is required.",
          "enhancement_user_authentication_required",
          401,
        );
      }
      return createEnhancementTransportClient(config, sessionToken);
    },
  });
}

function routeBasePath(value: unknown): string {
  const path = clean(value || "/api/handrail-enhancements", 2_000).replace(/\/+$/u, "");
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("?") || path.includes("#")) {
    throw new Error("routeBasePath must be a same-origin absolute path");
  }
  return path;
}

function sameOriginRequest(request: Request): boolean {
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).origin === new URL(request.url).origin; } catch { return false; }
}

function errorResponse(error: any): Response {
  const status = Number(error?.status || error?.statusCode) || 500;
  const safeStatus = status >= 400 && status <= 599 ? status : 500;
  return json(safeStatus, {
    error: clean(error?.message, 500) || "Enhancement request failed.",
    code: clean(error?.code, 120) || "enhancement_reporter_server_error",
  });
}

async function requestBody(request: Request): Promise<Record<string, any> | null> {
  if (!String(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return null;
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_FORWARD_BODY_BYTES) throw Object.assign(new Error("Enhancement request body is too large."), { status: 413, code: "enhancement_request_too_large" });
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_FORWARD_BODY_BYTES) throw Object.assign(new Error("Enhancement request body is too large."), { status: 413, code: "enhancement_request_too_large" });
  try {
    const body = JSON.parse(text);
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function enhancementPayload(body: Record<string, any>): Record<string, unknown> | null {
  const title = clean(body.title, 500);
  const description = clean(body.description, 20_000);
  const idempotencyKey = clean(body.idempotency_key, 255);
  const conversationId = clean(body.external_conversation_id, 512);
  if (!title || !description || !idempotencyKey || !conversationId) return null;
  if (Array.isArray(body.attachments) && body.attachments.length > MAX_ENHANCEMENT_IMAGES) return null;
  const attachments = Array.isArray(body.attachments) ? body.attachments.map((item: any) => ({
    filename: clean(item?.filename, 200),
    data_url: clean(item?.data_url, 8 * 1024 * 1024),
    source: item?.source === "clipboard" ? "clipboard" : "upload",
  })) : [];
  const context = body.context && typeof body.context === "object" && !Array.isArray(body.context) ? body.context : {};
  return {
    idempotency_key: idempotencyKey,
    external_conversation_id: conversationId,
    submission_kind: "enhancement",
    source: ENHANCEMENT_SOURCE,
    title,
    description,
    priority: ["low", "medium", "high", "urgent"].includes(body.priority) ? body.priority : "medium",
    context: {
      route: clean(context.route, 2_000) || null,
      page_title: clean(context.page_title, 500) || null,
      app_version: clean(context.app_version, 160) || null,
      viewport: clean(context.viewport, 80) || null,
    },
    reporter_sdk: reporterIdentity("node"),
    attachments,
  };
}

const INFORMATION_REQUEST_ANSWER_KEYS = new Set(["information_request_id", "option", "answer"]);

function informationRequestAnswerBody(
  { information_request_id, option, answer }: Omit<EnhancementInformationRequestAnswerPayload, "request_id">,
): Record<string, string> {
  return {
    information_request_id,
    ...(option !== undefined ? { option } : {}),
    ...(answer !== undefined ? { answer } : {}),
  };
}

/** Validates the browser body to exactly Handrail's answer shape, or returns null. */
function informationRequestAnswerPayload(body: Record<string, any> | null): Omit<EnhancementInformationRequestAnswerPayload, "request_id"> | null {
  if (!body || Object.keys(body).some((key) => !INFORMATION_REQUEST_ANSWER_KEYS.has(key))) return null;
  const informationRequestId = clean(body.information_request_id, 160);
  if (!informationRequestId) return null;
  if (body.option != null && (typeof body.option !== "string" || !body.option.trim())) return null;
  if (body.answer != null && typeof body.answer !== "string") return null;
  const option = typeof body.option === "string" ? body.option : undefined;
  const answer = typeof body.answer === "string" ? body.answer.trim() : "";
  if (answer.length > MAX_INFORMATION_REQUEST_ANSWER_LENGTH || (!option && !answer)) return null;
  return {
    information_request_id: informationRequestId,
    ...(option ? { option } : {}),
    ...(answer ? { answer } : {}),
  };
}

function decodePathPart(value: string): string | null {
  try { return clean(decodeURIComponent(value), 160) || null; } catch { return null; }
}

/**
 * Framework-neutral Web Request/Response handler. Mount it behind the host
 * application's authenticated session route and pass only an opaque Known User
 * session from the resolver. Cookies and application authorization headers are
 * never forwarded to Handrail.
 */
export function createSameOriginEnhancementReporterHandler<RequestType extends Request = Request>(
  config: SameOriginEnhancementReporterConfig<RequestType>,
): (request: RequestType) => Promise<Response> {
  if (typeof config.resolveApplicationSessionToken !== "function") throw new Error("resolveApplicationSessionToken is required");
  const basePath = routeBasePath(config.routeBasePath);
  const createClient = config.createClient || ((sessionToken: string) => createEnhancementTransportClient(config, sessionToken));

  return async (request: RequestType): Promise<Response> => {
    if (config.enabled === false) return json(404, { error: "Enhancement reporting is disabled.", code: "enhancement_reporting_disabled" });
    if (!sameOriginRequest(request)) return json(403, { error: "Cross-site enhancement requests are denied.", code: "enhancement_cross_site_denied" });
    let path: string;
    try { path = new URL(request.url).pathname; } catch { return json(400, { error: "Invalid request URL.", code: "enhancement_route_invalid" }); }
    if (path !== basePath && !path.startsWith(`${basePath}/`)) return json(404, { error: "Enhancement route not found.", code: "enhancement_route_not_found" });
    const relative = path.slice(basePath.length).replace(/^\//u, "");
    const parts = relative ? relative.split("/") : [];
    const sessionToken = clean(await config.resolveApplicationSessionToken(request), 8_192);
    if (!sessionToken) return json(401, { error: "An authenticated application user is required.", code: "enhancement_user_authentication_required" });

    try {
      const client = createClient(sessionToken);
      if (request.method === "GET" && parts.length === 1 && parts[0] === "policy") return json(200, await client.discover());
      if (request.method === "GET" && parts.length === 0) {
        const url = new URL(request.url);
        return json(200, await client.list({
          limit: url.searchParams.get("limit") || undefined,
          offset: url.searchParams.get("offset") || undefined,
          search: url.searchParams.get("search") || undefined,
          status_group: url.searchParams.get("status_group") || url.searchParams.get("statusGroup") || undefined,
          sort: url.searchParams.get("sort") || undefined,
          visibility: url.searchParams.get("visibility") || undefined,
          ...(url.searchParams.get("audience") === "all" ? { audience: "all" } : {}),
        }));
      }
      if (request.method === "POST" && parts.length === 2 && parts[0] === "requests" && parts[1] === "dismiss-succeeded") {
        return json(200, await client.dismissSucceeded());
      }
      if (parts[0] === "requests" && parts.length >= 2) {
        const requestId = decodePathPart(parts[1]);
        if (!requestId) return json(404, { error: "Enhancement request not found.", code: "enhancement_request_not_found" });
        if (request.method === "GET" && parts.length === 2) return json(200, await client.lookup({ request_id: requestId, ...(new URL(request.url).searchParams.get("audience") === "all" ? { audience: "all" as const } : {}) }));
        if (request.method === "GET" && parts.length === 3 && parts[2] === "release-status") return json(200, await client.releaseStatus({ request_id: requestId }));
        if (request.method === "POST" && parts.length === 3 && parts[2] === "dismiss") return json(200, await client.dismiss({ request_id: requestId }));
        if (request.method === "POST" && parts.length === 3 && parts[2] === "subscription") {
          if (typeof client.subscribe !== "function") {
            return json(501, { error: "Update notifications are not supported by this transport.", code: "enhancement_notifications_unsupported" });
          }
          const body = await requestBody(request);
          const source = body?.reporter_notification;
          if (source?.notify_on_resolution !== true) {
            return json(400, { error: "A valid notification preference is required.", code: "enhancement_notification_invalid" });
          }
          return json(201, await client.subscribe({
            request_id: requestId,
            reporter_notification: {
              notify_on_resolution: true,
              consent_version: clean(source?.consent_version, 40) || "v1",
            },
          }));
        }
        if (request.method === "DELETE" && parts.length === 3 && parts[2] === "dismiss") return json(200, await client.restore({ request_id: requestId }));
        if (request.method === "GET" && parts.length === 4 && parts[2] === "attachments") {
          const attachmentId = decodePathPart(parts[3]);
          if (!attachmentId) return json(404, { error: "Enhancement image not found.", code: "enhancement_attachment_not_found" });
          const attachment = await client.downloadAttachment({ request_id: requestId, attachment_id: attachmentId });
          const safeName = clean(attachment.filename, 160).replace(/["\r\n]/gu, "") || "enhancement-image";
          return new Response(attachment.data as BodyInit, { status: 200, headers: {
            "content-type": attachment.mime_type,
            "content-length": String(attachment.size_bytes),
            "content-disposition": `${attachment.mime_type.startsWith("image/") ? "inline" : "attachment"}; filename="${safeName}"`,
            "cache-control": "private, no-store",
          } });
        }
        if (request.method === "POST" && parts.length === 3 && parts[2] === "clarifications") {
          if (typeof client.answerInformationRequest !== "function") {
            return json(501, { error: "Answering questions is not supported by this transport.", code: "information_request_answer_unsupported" });
          }
          const answer = informationRequestAnswerPayload(await requestBody(request));
          if (!answer) {
            return json(400, { error: "Send the question id with a listed choice or a written answer of 4000 characters or fewer.", code: "information_request_answer_invalid" });
          }
          return json(200, await client.answerInformationRequest({ request_id: requestId, ...answer }));
        }
        if (request.method === "POST" && parts.length === 3 && parts[2] === "cancel") {
          const body = await requestBody(request);
          return json(200, await client.cancel({ request_id: requestId, reason: clean(body?.reason, 2_000) || null }));
        }
      }
      if (request.method === "POST" && parts.length === 0) {
        const body = await requestBody(request);
        const payload = body ? enhancementPayload(body) : null;
        if (!payload) return json(400, { error: "A valid title, description, conversation id, and idempotency key are required.", code: "enhancement_request_invalid" });
        return json(201, await client.submit(payload));
      }
      return new Response(null, { status: 405, headers: { allow: "GET, POST, DELETE" } });
    } catch (error) {
      return errorResponse(error);
    }
  };
}

export { ENHANCEMENT_SOURCE, SDK_COMMIT, SDK_NAME, SDK_RELEASE_REF, SDK_VERSION } from "./identity";
