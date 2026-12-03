// 세입자 온보딩 — 로그인 없이 여는 링크(임차 신청서 / 청구서 조회·입금 통보 / 서류 제출).
//
// 입주 전 단계(신청 → 계약 서명 → 세대점검)는 이미 토큰 링크로 끝난다. 입주
// 후 단계는 그렇지 않아서, 청구서는 게스트 포털 로그인을 요구하고 서류는 카톡
// 사진으로 오갔다. 이 라우터가 그 두 개를 앞 단계와 같은 모양으로 맞춘다 —
// 링크 하나, 로그인 없음, 남는 기록은 원장에.
//
// 임차 신청서(`application`)만 계약보다 **앞**에 선다. 나머지 링크가 모두 계약
// ID 를 받아 발급되는 데 반해, 이 단계에는 아직 계약도 연락처도 없다 — 대상은
// 문의(lead)이고, 제출된 값이 연락처가 되는 것은 관리자가 승인한 뒤다.
//
// 서명이 필요한 단계는 여기 없다. 그쪽은 `contract_signing_requests`(전자서명
// 원장)가 정본이고, 퇴거 정산 확인서도 그 경로를 탄다.
import { Router, type IRouter } from "express";
import multer from "multer";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import {
  db, invoicesTable, contractsTable, contactsTable, accountsTable, documentsTable,
  accountContactsTable, tenantAccessLinksTable, contractSigningRequestsTable,
  conditionReportsTable, depositSettlementsTable, leadsTable,
} from "@workspace/db";
import { insertLeadWithGeneratedRef } from "../lib/leadRef";
import { logAction } from "../utils/auditLog";
import { requireGuestAuth } from "../middlewares/requireGuestAuth";
import { clientIp } from "../services/contractSigning.js";
import {
  appendLinkAudit, appendLinkSubmission, cancelTenantLink, createTenantLink,
  listTenantLinks, markTenantLinkCompleted, resolveTenantLink, serializeTenantLink,
  tenantLinkUrl, type TenantLinkKind,
} from "../services/tenantLinks.js";
import { buildInvoiceDocInput, invoiceFilename, sendPdf } from "./invoices.js";
import { buildInvoiceHtml } from "../lib/documents/invoiceDocument";
import { loadInvoiceEvidence } from "../lib/documents/invoiceEvidence";
import { resolveCompanyInfo } from "../lib/documents/companyInfo";
import { resolveTemplateBody } from "../lib/documents/templateEngine";
import { normalizeLang, type DocLang } from "../lib/documents/i18n";
import { formatDocMoney } from "../lib/documents/theme";
import { resolveDocFolder } from "../lib/documents/docFileName";
import { calcRetentionDate } from "../lib/retention";
import { decodeUploadFilename } from "../lib/uploadFilename";
import { isCloudinaryConfigured, uploadPrivateToCloudinary, uploadToCloudinary, cldFolder } from "../utils/cloudinary";
import { sendLeadNotificationEmail, sendTenantLinkEmail } from "../lib/email";
import { formatPersonName } from "../lib/nameFormat";

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const adminRouter: IRouter = Router();
const publicRouter: IRouter = Router();
const guestRouter: IRouter = Router();
guestRouter.use("/v1/guest", requireGuestAuth);

function fail(res: any, code: number, error: string, message: string): void {
  res.status(code).json({ success: false, error: { code: error, message } });
}

/** 링크가 죽어 있을 때 공개 화면에 그대로 띄울 한국어 사유. */
const FAILURE_MESSAGE: Record<string, string> = {
  not_found: "유효하지 않은 링크입니다.",
  expired: "링크 유효기간이 지났습니다. 담당자에게 재발송을 요청해 주세요.",
  cancelled: "취소된 링크입니다. 담당자에게 문의해 주세요.",
  completed: "이미 처리가 완료된 링크입니다.",
};

function failLink(res: any, failure: string): void {
  res.status(failure === "not_found" ? 404 : 410).json({
    success: false,
    error: { code: failure, message: FAILURE_MESSAGE[failure] ?? "링크를 사용할 수 없습니다." },
  });
}

function reqLang(req: any): DocLang {
  return normalizeLang(
    (typeof req.query?.lang === "string" ? req.query.lang : undefined)
    ?? (req.headers?.["accept-language"] as string | undefined),
  );
}

/* ═══════════════════════════════════════════════════════════════════════════
   제출 가능한 서류 종류
   ═══════════════════════════════════════════════════════════════════════════
   doc_type 은 곧 보존기간 정책 키(`lib/retention.ts`)다. 그래서 세입자에게
   보여 줄 한국어 이름은 doc_type 이 아니라 `label` 로 따로 실어 보낸다 —
   "재직증명서"와 "주민등록등본"은 보존 규칙이 같은 일반 서류(other)이지만
   요청서에는 각자의 이름으로 찍혀야 한다. */

const REQUESTABLE_DOC_TYPES: Record<string, { personOnly?: boolean }> = {
  id_document: { personOnly: true },    // 30일 보존 — 사람(연락처)에만 붙는다
  visa_document: { personOnly: true },  // 30일 보존
  bank_account_copy: {},                // 5년
  other: {},                            // 2년
};

/** 관리자 화면의 체크박스 목록 — 한국 임대차에서 실제로 받는 서류들. */
const DOC_PRESETS: Array<{ key: string; doc_type: string; label: string; required: boolean }> = [
  { key: "id", doc_type: "id_document", label: "신분증 사본", required: true },
  { key: "bank", doc_type: "bank_account_copy", label: "통장 사본", required: true },
  { key: "visa", doc_type: "visa_document", label: "외국인등록증 · 비자", required: false },
  { key: "employment", doc_type: "other", label: "재직 · 재학 증명서", required: false },
  { key: "business", doc_type: "other", label: "사업자등록증", required: false },
  { key: "residence", doc_type: "other", label: "주민등록등본", required: false },
  { key: "seal", doc_type: "other", label: "인감증명서", required: false },
];

interface RequestedDoc {
  key: string;
  doc_type: string;
  label: string;
  required: boolean;
}

function parseRequestedDocs(raw: unknown): RequestedDoc[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: RequestedDoc[] = [];
  for (const [i, item] of list.entries()) {
    if (!item || typeof item !== "object") continue;
    const docType = String((item as any).doc_type ?? "other");
    if (!REQUESTABLE_DOC_TYPES[docType]) continue;
    const label = String((item as any).label ?? "").trim().slice(0, 120);
    if (!label) continue;
    out.push({
      key: String((item as any).key ?? `d${i + 1}`).slice(0, 40),
      doc_type: docType,
      label,
      required: (item as any).required !== false,
    });
  }
  return out;
}

/* ═══════════════════════════════════════════════════════════════════════════
   ADMIN — 링크 발급 · 조회 · 회수
   ═══════════════════════════════════════════════════════════════════════════ */

adminRouter.get("/v1/tenant-links/doc-presets", (_req, res): void => {
  res.json({ success: true, data: DOC_PRESETS });
});

/**
 * 관리자 대기열 — 세입자가 남긴 것(입금 통보·서류 제출)을 최신순으로 훑는다.
 * 상세 화면을 하나씩 열지 않고도 "처리할 게 있나"를 한 화면에서 본다.
 */
adminRouter.get("/v1/tenant-links", async (req, res): Promise<void> => {
  try {
    const kind = typeof req.query.kind === "string" ? req.query.kind : null;
    const status = typeof req.query.status === "string" ? req.query.status : null;
    const limit = Math.min(Number(req.query.limit) || 100, 300);

    const where = [
      kind ? eq(tenantAccessLinksTable.kind, kind) : undefined,
      status ? eq(tenantAccessLinksTable.status, status) : undefined,
    ].filter(Boolean);

    const rows = await db
      .select()
      .from(tenantAccessLinksTable)
      .where(where.length ? and(...(where as any[])) : undefined)
      .orderBy(desc(tenantAccessLinksTable.updated_at))
      .limit(limit);

    // 참조 번호를 곁들인다 — 목록에서 청구번호·계약번호 없이는 아무 의미가 없다.
    const invoiceIds = rows.filter((r) => r.context_type === "invoice").map((r) => r.context_id);
    const contractIds = rows.filter((r) => r.context_type === "contract").map((r) => r.context_id);
    const leadIds = rows.filter((r) => r.context_type === "lead").map((r) => r.context_id);
    const invoiceRefs = invoiceIds.length
      ? await db.select({ id: invoicesTable.id, ref: invoicesTable.invoice_ref })
          .from(invoicesTable).where(inArray(invoicesTable.id, invoiceIds))
      : [];
    const contractRefs = contractIds.length
      ? await db.select({ id: contractsTable.id, ref: contractsTable.contract_ref })
          .from(contractsTable).where(inArray(contractsTable.id, contractIds))
      : [];
    const leadRefs = leadIds.length
      ? await db.select({ id: leadsTable.id, ref: leadsTable.lead_ref })
          .from(leadsTable).where(inArray(leadsTable.id, leadIds))
      : [];
    const refMap = new Map<string, string>([
      ...invoiceRefs.map((r) => [`invoice:${r.id}`, r.ref] as [string, string]),
      ...contractRefs.map((r) => [`contract:${r.id}`, r.ref] as [string, string]),
      ...leadRefs.map((r) => [`lead:${r.id}`, r.ref] as [string, string]),
    ]);

    res.json({
      success: true,
      data: rows.map((r) => ({
        ...serializeTenantLink(r),
        context_ref: refMap.get(`${r.context_type}:${r.context_id}`) ?? null,
      })),
    });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

adminRouter.get("/v1/tenant-links/:id", async (req, res): Promise<void> => {
  const [row] = await db.select().from(tenantAccessLinksTable)
    .where(eq(tenantAccessLinksTable.id, Number(req.params.id))).limit(1);
  if (!row) { fail(res, 404, "NOT_FOUND", "링크를 찾을 수 없습니다."); return; }
  res.json({ success: true, data: serializeTenantLink(row, { withAudit: true }) });
});

adminRouter.delete("/v1/tenant-links/:id", async (req, res): Promise<void> => {
  const id = Number(req.params.id);
  await cancelTenantLink(id);
  void logAction({ entityType: "tenant_access_link", entityId: id, action: "UPDATE", actorId: (req as any).user?.id ?? null, newValue: { status: "cancelled" } });
  res.json({ success: true });
});

/** 링크를 다시 메일로 보낸다(주소만 바뀐 재발송이 아니라 같은 토큰 그대로). */
adminRouter.post("/v1/tenant-links/:id/resend", async (req, res): Promise<void> => {
  try {
    const [row] = await db.select().from(tenantAccessLinksTable)
      .where(eq(tenantAccessLinksTable.id, Number(req.params.id))).limit(1);
    if (!row) { fail(res, 404, "NOT_FOUND", "링크를 찾을 수 없습니다."); return; }
    const to = (typeof req.body?.to === "string" && req.body.to.trim()) || row.sent_to;
    if (!to) { fail(res, 400, "NO_RECIPIENT", "받는 사람 주소가 없습니다."); return; }

    const email = await emailForLink(row, to, typeof req.body?.lang === "string" ? req.body.lang : row.lang);
    if (email.ok) {
      await db.update(tenantAccessLinksTable).set({ sent_to: to, updated_at: new Date() })
        .where(eq(tenantAccessLinksTable.id, row.id));
      void appendLinkAudit(row.id, { event: "resent", to });
    }
    res.json({ success: email.ok, data: { to }, email });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

/* ═══════════════════════════════════════════════════════════════════════════
   임차 신청서 — 계약보다 먼저 서는 단계
   ═══════════════════════════════════════════════════════════════════════════
   나머지 링크는 모두 계약 ID 를 받아 발급된다. 이 단계에는 계약이 없다 — 아직
   심사 전이고, 임차인이 될지도 모르는 사람이다. 그래서 대상은 문의(lead)이고,
   제출된 값은 그대로 보관만 된다. 연락처가 되는 것은 관리자가 승인한 뒤다.

   두 갈래로 들어온다.
     ① 담당자가 문의에서 발급하는 토큰 링크 — 아는 값을 미리 채워 보낸다.
     ② 홈페이지에 상시 열려 있는 공개 폼 — 문의 자체가 없는 사람이 바로 낸다.
        이쪽은 제출과 동시에 문의(lead)를 만들고 같은 원장에 기록을 남긴다.
   어느 쪽으로 들어와도 관리자가 보는 화면과 승인 절차는 하나다.

   **신분증과 주민등록번호는 여기서 받지 않는다.** 심사에서 떨어질 사람의
   주민등록번호까지 쌓이기 때문이다. 그 둘은 계약이 정해진 뒤 서류 제출
   요청(`doc_request`)으로 받는다 — 신분증은 30일 보존이고 사람(연락처)에 붙는다. */

/** 승인하면 연락처(contacts)에 그대로 앉는 칸들. */
const APPLICATION_CONTACT_FIELDS = [
  "first_name", "last_name", "email", "mobile_number",
  "date_of_birth", "nationality", "sns_type", "sns_id",
  "address_line1", "suburb", "state", "postcode", "country",
  // 재직·재학 — 한국 임대차 심사에서 실제로 묻는 값이고, 명함 칸을 그대로 쓴다.
  "company_name", "job_title",
] as const;

/**
 * 심사와 계약 준비에는 필요하지만 연락처에 앉을 자리가 없는 칸들. 링크 원장에만
 * 남고, 계약이 만들어질 때 담당자가 옮긴다.
 *
 * 차량·반려동물은 **여부만** 묻는다. 차량번호와 반려동물의 종류·마리수 같은 상세는
 * 입주 신청서(`intake`)에서 받는다 — 심사 단계에서는 "있다/없다"가 방을 배정할 수
 * 있는지를 가르고, 상세는 계약이 확정된 뒤라야 확정되기 때문이다.
 */
const APPLICATION_DETAIL_FIELDS = [
  "preferred_move_in_date", "preferred_duration_months", "preferred_space_type",
  "preferred_budget", "household_size", "has_vehicle", "has_pet", "note",
] as const;

const APPLICATION_FIELDS: readonly string[] = [
  ...APPLICATION_CONTACT_FIELDS, ...APPLICATION_DETAIL_FIELDS,
];

/** 예/아니오 칸의 값은 세 가지다 — "yes" / "no" / 미응답(빈 문자열). */
const YES_NO = new Set(["yes", "no"]);

interface ParsedApplication {
  answers: Record<string, string>;
  error?: { code: string; message: string };
}

/**
 * 제출값을 훑어 담는다. 필수는 성·이름·휴대전화·이메일 네 칸과 개인정보 수집
 * 동의다. 이 넷은 연락처를 만들 때 그대로 앉는 칸이라 하나라도 비면 담당자가
 * 다시 물어야 한다 — 나머지는 비어 있어도 심사를 시작할 수 있다.
 */
function parseApplication(body: Record<string, unknown>): ParsedApplication {
  const answers: Record<string, string> = {};
  for (const f of APPLICATION_FIELDS) {
    const v = body[f];
    if (typeof v === "string" && v.trim()) answers[f] = v.trim().slice(0, 500);
  }
  for (const f of ["has_vehicle", "has_pet"]) {
    if (answers[f] && !YES_NO.has(answers[f]!)) delete answers[f];
  }
  if (!answers["last_name"]) {
    return { answers, error: { code: "NO_LAST_NAME", message: "성을 입력해 주세요." } };
  }
  if (!answers["first_name"]) {
    return { answers, error: { code: "NO_FIRST_NAME", message: "이름을 입력해 주세요." } };
  }
  if (!answers["mobile_number"]) {
    return { answers, error: { code: "NO_PHONE", message: "연락처를 입력해 주세요." } };
  }
  const email = answers["email"] ?? "";
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    return { answers, error: { code: "NO_EMAIL", message: "이메일 주소를 확인해 주세요." } };
  }
  if (body["consent"] !== true) {
    return { answers, error: { code: "NO_CONSENT", message: "개인정보 수집·이용에 동의해 주셔야 접수됩니다." } };
  }
  return { answers };
}

/** 문의에서 아는 값을 미리 채워 보낸다 — 빈 양식은 사람을 대충 적게 만든다. */
function applicationPrefill(lead: any): Record<string, unknown> {
  return {
    first_name: lead?.first_name ?? null,
    last_name: lead?.last_name ?? null,
    email: lead?.email ?? null,
    mobile_number: lead?.phone ?? null,
    nationality: lead?.nationality ?? null,
    preferred_move_in_date: lead?.preferred_check_in_date ?? null,
    preferred_space_type: lead?.preferred_space_type ?? null,
  };
}

/** 담당자가 문의에서 신청서 링크를 발급한다. */
adminRouter.post("/v1/leads/:id/apply-link", async (req, res): Promise<void> => {
  try {
    const id = Number(req.params.id);
    const [lead] = await db.select().from(leadsTable).where(eq(leadsTable.id, id)).limit(1);
    if (!lead) { fail(res, 404, "NOT_FOUND", "문의를 찾을 수 없습니다."); return; }

    const lang = normalizeLang(typeof req.body?.lang === "string" ? req.body.lang : undefined);
    const days = Number(req.body?.expiry_days);
    const to = (typeof req.body?.to === "string" && req.body.to.trim()) || lead.email || null;

    const link = await createTenantLink({
      kind: "application",
      contextType: "lead",
      contextId: id,
      lang,
      sentTo: to,
      expiryDays: Number.isFinite(days) && days > 0 ? days : 14,
      payload: {
        lead_ref: lead.lead_ref,
        tenant_name: formatPersonName(lead.first_name, lead.last_name) || null,
        note: typeof req.body?.note === "string" ? req.body.note.slice(0, 1000) : null,
        prefill: applicationPrefill(lead),
      },
    });

    void logAction({
      entityType: "lead", entityId: id, action: "UPDATE",
      actorId: (req as any).user?.id ?? null,
      newValue: { apply_link_issued: link.id },
    });

    let email: { ok: boolean; skipped?: boolean; error?: string } | null = null;
    if (req.body?.send_email) {
      email = to ? await emailForLink(link, to, lang) : { ok: false, error: "NO_RECIPIENT" };
      if (email.ok) void appendLinkAudit(link.id, { event: "emailed", to });
    }

    res.status(201).json({ success: true, data: serializeTenantLink(link), email });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

adminRouter.get("/v1/leads/:id/apply-link", async (req, res): Promise<void> => {
  const rows = await listTenantLinks("application", "lead", Number(req.params.id));
  res.json({ success: true, data: rows.map((r) => serializeTenantLink(r, { withAudit: true })) });
});

/* ── 청구서 결제 링크 ────────────────────────────────────────────────────── */

/** 인보이스 한 건의 사람 읽는 요약 — 메일 본문과 공개 화면이 같은 값을 쓴다. */
async function invoiceSummary(invoiceId: number, lang: DocLang) {
  const doc = await buildInvoiceDocInput(invoiceId, lang);
  if (!doc) return null;
  const [row] = await db.select().from(invoicesTable).where(eq(invoicesTable.id, invoiceId)).limit(1);
  return { doc, row: row ?? null };
}

adminRouter.post("/v1/invoices/:id/pay-link", async (req, res): Promise<void> => {
  try {
    const id = Number(req.params.id);
    const lang = normalizeLang(typeof req.body?.lang === "string" ? req.body.lang : undefined);
    const summary = await invoiceSummary(id, lang);
    if (!summary?.row) { fail(res, 404, "NOT_FOUND", "청구서를 찾을 수 없습니다."); return; }
    const { doc, row } = summary;
    if (row.status === "Void") { fail(res, 409, "VOID", "취소된 청구서에는 링크를 발급하지 않습니다."); return; }

    // 만료는 납기일 + 30일이 자연스럽다 — 납기 전에 링크가 죽으면 안 되고,
    // 연체된 청구서도 한 달은 열려 있어야 독촉이 성립한다.
    const dueMs = row.due_date ? Date.parse(`${row.due_date}T23:59:59`) : NaN;
    const expiresAt = Number.isFinite(dueMs)
      ? new Date(dueMs + 30 * 24 * 60 * 60 * 1000)
      : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const link = await createTenantLink({
      kind: "invoice_pay",
      contextType: "invoice",
      contextId: id,
      accountId: row.account_id ?? null,
      contactId: Number.isFinite(Number(req.body?.contact_id)) ? Number(req.body.contact_id) : null,
      lang,
      sentTo: typeof req.body?.to === "string" ? req.body.to.trim() : (doc.account_email ?? null),
      expiresAt,
      payload: {
        // 발급 시점 스냅숏 — 나중에 청구서를 정정해도 "그때 보낸 금액"이 남는다.
        invoice_ref: doc.invoice_ref,
        amount: doc.total_amount ?? doc.amount,
        currency: doc.currency,
        due_date: doc.due_date,
        account_name: doc.account_name,
      },
    });

    void logAction({
      entityType: "invoice", entityId: id, action: "UPDATE",
      actorId: (req as any).user?.id ?? null,
      newValue: { pay_link_issued: link.id, expires_at: link.expires_at },
    });

    let email: { ok: boolean; skipped?: boolean; error?: string } | null = null;
    const to = (typeof req.body?.to === "string" && req.body.to.trim()) || doc.account_email;
    if (req.body?.send_email) {
      email = to ? await emailForLink(link, to, lang) : { ok: false, error: "NO_RECIPIENT" };
      if (email.ok) void appendLinkAudit(link.id, { event: "emailed", to });
    }

    res.status(201).json({ success: true, data: serializeTenantLink(link), email });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

adminRouter.get("/v1/invoices/:id/pay-link", async (req, res): Promise<void> => {
  const rows = await listTenantLinks("invoice_pay", "invoice", Number(req.params.id));
  res.json({ success: true, data: rows.map((r) => serializeTenantLink(r, { withAudit: true })) });
});

/* ── 서류 제출 요청 ──────────────────────────────────────────────────────── */

adminRouter.post("/v1/contracts/:id/document-request", async (req, res): Promise<void> => {
  try {
    const id = Number(req.params.id);
    const [contract] = await db.select().from(contractsTable).where(eq(contractsTable.id, id)).limit(1);
    if (!contract) { fail(res, 404, "NOT_FOUND", "계약을 찾을 수 없습니다."); return; }

    const items = parseRequestedDocs(req.body?.items);
    if (!items.length) { fail(res, 400, "NO_ITEMS", "요청할 서류를 한 개 이상 선택해 주세요."); return; }

    // 신분증·비자는 사람(연락처)에 붙는 서류다 — 붙일 사람이 없으면 30일 보존
    // 서류가 7년 보존 계약서에 얹히게 되므로 발급 단계에서 막는다.
    const contactId = Number.isFinite(Number(req.body?.contact_id))
      ? Number(req.body.contact_id)
      : await tenantContactId(contract);
    if (items.some((i) => REQUESTABLE_DOC_TYPES[i.doc_type]?.personOnly) && !contactId) {
      fail(res, 400, "NO_CONTACT", "신분증·비자를 요청하려면 계약에 임차인 연락처가 연결되어 있어야 합니다.");
      return;
    }

    const lang = normalizeLang(typeof req.body?.lang === "string" ? req.body.lang : undefined);
    const tenant = contactId ? await contactBrief(contactId) : null;
    const days = Number(req.body?.expiry_days);

    const link = await createTenantLink({
      kind: "doc_request",
      contextType: "contract",
      contextId: id,
      contactId,
      accountId: contract.tenant_account_id ?? null,
      lang,
      sentTo: (typeof req.body?.to === "string" && req.body.to.trim()) || tenant?.email || null,
      expiryDays: Number.isFinite(days) && days > 0 ? days : 14,
      payload: {
        contract_ref: contract.contract_ref,
        note: typeof req.body?.note === "string" ? req.body.note.slice(0, 1000) : null,
        tenant_name: tenant?.name ?? null,
        items,
      },
    });

    void logAction({
      entityType: "contract", entityId: id, action: "UPDATE",
      actorId: (req as any).user?.id ?? null,
      newValue: { document_request_issued: link.id, items: items.map((i) => i.label) },
    });

    let email: { ok: boolean; skipped?: boolean; error?: string } | null = null;
    const to = (typeof req.body?.to === "string" && req.body.to.trim()) || tenant?.email || null;
    if (req.body?.send_email) {
      email = to ? await emailForLink(link, to, lang) : { ok: false, error: "NO_RECIPIENT" };
      if (email.ok) void appendLinkAudit(link.id, { event: "emailed", to });
    }

    res.status(201).json({ success: true, data: serializeTenantLink(link), email });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

adminRouter.get("/v1/contracts/:id/document-request", async (req, res): Promise<void> => {
  const rows = await listTenantLinks("doc_request", "contract", Number(req.params.id));
  res.json({ success: true, data: rows.map((r) => serializeTenantLink(r, { withAudit: true })) });
});


/* ── 입주 신청서 ─────────────────────────────────────────────────────────────
   계약서에는 임대 조건이 다 들어 있다. 정작 입주 당일 관리사무소가 묻는 것들 —
   차량 등록, 반려동물, 실제 거주 인원, 급할 때 연락할 사람 — 은 계약서에 없고,
   지금까지 전화·카톡으로 오가다 어디에도 남지 않았다. 세입자가 링크로 직접
   확인·기입하면 그 값이 연락처와 계약에 앉는다(관리자 승인 후).

   보낸 값을 곧바로 덮어쓰지 않는 이유: 세입자가 급히 적은 한 글자가 이미 검증된
   연락처를 지울 수 있다. 제출은 그대로 보관하고, 반영은 관리자가 한 번 본 뒤에
   누른다(명함 OCR 과 같은 규칙). */

/** 입주 신청서가 미리 채워 보여 줄 값 — 세입자는 "고칠 것만" 고치면 된다. */
async function intakePrefill(contactId: number | null, contract: any) {
  const base: Record<string, unknown> = {
    move_in_date: contract?.start_date ?? null,
    vehicle_no: contract?.vehicle_no ?? null,
    pet_note: contract?.pet_note ?? null,
    cohabitants: contract?.cohabitants ?? null,
  };
  if (!contactId) return base;
  const [c] = await db.select().from(contactsTable).where(eq(contactsTable.id, contactId)).limit(1);
  if (!c) return base;
  return {
    ...base,
    first_name: c.first_name, last_name: c.last_name,
    email: c.email, mobile_number: c.mobile_number,
    sns_type: c.sns_type, sns_id: c.sns_id,
    date_of_birth: c.date_of_birth, nationality: c.nationality,
    address_line1: c.address_line1, suburb: c.suburb, state: c.state,
    postcode: c.postcode, country: c.country,
    emergency_contact_name: c.emergency_contact_name,
    emergency_contact_relation: c.emergency_contact_relation,
    emergency_contact_phone: c.emergency_contact_phone,
    profile_photo_url: c.profile_photo_url,
  };
}

adminRouter.post("/v1/contracts/:id/intake-request", async (req, res): Promise<void> => {
  try {
    const id = Number(req.params.id);
    const [contract] = await db.select().from(contractsTable).where(eq(contractsTable.id, id)).limit(1);
    if (!contract) { fail(res, 404, "NOT_FOUND", "계약을 찾을 수 없습니다."); return; }

    const contactId = Number.isFinite(Number(req.body?.contact_id))
      ? Number(req.body.contact_id)
      : await tenantContactId(contract);
    if (!contactId) {
      // 신청서가 돌아올 자리가 없으면 받아 봐야 둘 데가 없다.
      fail(res, 400, "NO_CONTACT", "입주 신청서를 보내려면 계약에 임차인 연락처가 연결되어 있어야 합니다.");
      return;
    }

    const lang = normalizeLang(typeof req.body?.lang === "string" ? req.body.lang : undefined);
    const tenant = await contactBrief(contactId);
    const days = Number(req.body?.expiry_days);

    const link = await createTenantLink({
      kind: "intake",
      contextType: "contract",
      contextId: id,
      contactId,
      accountId: contract.tenant_account_id ?? null,
      lang,
      sentTo: (typeof req.body?.to === "string" && req.body.to.trim()) || tenant?.email || null,
      expiryDays: Number.isFinite(days) && days > 0 ? days : 14,
      payload: {
        contract_ref: contract.contract_ref,
        tenant_name: tenant?.name ?? null,
        note: typeof req.body?.note === "string" ? req.body.note.slice(0, 1000) : null,
        prefill: await intakePrefill(contactId, contract),
      },
    });

    void logAction({
      entityType: "contract", entityId: id, action: "UPDATE",
      actorId: (req as any).user?.id ?? null,
      newValue: { intake_request_issued: link.id },
    });

    let email: { ok: boolean; skipped?: boolean; error?: string } | null = null;
    const to = (typeof req.body?.to === "string" && req.body.to.trim()) || tenant?.email || null;
    if (req.body?.send_email) {
      email = to ? await emailForLink(link, to, lang) : { ok: false, error: "NO_RECIPIENT" };
      if (email.ok) void appendLinkAudit(link.id, { event: "emailed", to });
    }

    res.status(201).json({ success: true, data: serializeTenantLink(link), email });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

adminRouter.get("/v1/contracts/:id/intake-request", async (req, res): Promise<void> => {
  const rows = await listTenantLinks("intake", "contract", Number(req.params.id));
  res.json({ success: true, data: rows.map((r) => serializeTenantLink(r, { withAudit: true })) });
});

/** 연락처에 그대로 앉는 칸들. 나머지(차량·반려동물·동거인)는 계약에 앉는다. */
const INTAKE_CONTACT_FIELDS = [
  "first_name", "last_name", "email", "mobile_number", "date_of_birth", "nationality",
  "address_line1", "suburb", "state", "postcode", "country",
  "emergency_contact_name", "emergency_contact_relation", "emergency_contact_phone",
  "profile_photo_url",
  // 메신저 — 입주 당일 연락은 대개 카카오톡·LINE 으로 간다.
  "sns_type", "sns_id",
] as const;
const INTAKE_CONTRACT_FIELDS = ["vehicle_no", "pet_note", "cohabitants"] as const;

/**
 * 승인된 임차 신청서를 연락처로 앉힌다.
 *
 * 같은 이메일의 연락처가 이미 있으면 **비어 있는 칸만** 채운다. 신청서는 심사
 * 전에 급히 적히는 문서라, 이미 검증된 전화번호나 주소를 한 글자로 덮으면
 * 되돌릴 방법이 없다. 새 사람이면 그대로 만든다.
 *
 * 차량·반려동물 여부와 희망 조건은 연락처에 앉히지 않는다 — 링크 원장에 남아
 * 있고, 계약을 만들 때 담당자가 옮긴다.
 */
async function applyApplication(link: any, req: any, res: any): Promise<void> {
  const subs = Array.isArray(link.submissions) ? link.submissions : [];
  const latest = [...subs].reverse().find((x: any) => x?.event === "application") as any;
  if (!latest) { fail(res, 409, "NO_SUBMISSION", "아직 제출된 내용이 없습니다."); return; }
  const answers = (latest.answers ?? {}) as Record<string, string>;

  const patch: Record<string, string> = {};
  for (const f of APPLICATION_CONTACT_FIELDS) {
    const v = answers[f];
    if (typeof v === "string" && v.trim()) patch[f] = v.trim();
  }

  const email = (answers["email"] ?? "").trim().toLowerCase();
  let contactId = link.contact_id as number | null;
  let created = false;

  if (!contactId && email) {
    const [existing] = await db
      .select({ id: contactsTable.id })
      .from(contactsTable)
      .where(and(eq(contactsTable.email, email), isNull(contactsTable.deleted_at)))
      .limit(1);
    contactId = existing?.id ?? null;
  }

  if (contactId) {
    const [current] = await db.select().from(contactsTable).where(eq(contactsTable.id, contactId)).limit(1);
    const fill: Record<string, string> = {};
    for (const [k, v] of Object.entries(patch)) {
      const now = (current as any)?.[k];
      if (now == null || String(now).trim() === "") fill[k] = v;
    }
    if (Object.keys(fill).length) {
      await db.update(contactsTable)
        .set({ ...fill, updated_at: new Date() } as never)
        .where(eq(contactsTable.id, contactId));
    }
    void logAction({
      entityType: "contact", entityId: contactId, action: "UPDATE",
      actorId: req.user?.id ?? null,
      newValue: { application_applied: Object.keys(fill) },
    });
  } else {
    const [row] = await db.insert(contactsTable).values({
      ...patch,
      // 성·이름 중 한쪽만 온 신청서가 실제로 들어온다. notNull 두 칸을 막되
      // 사람이 보면 무엇이 비었는지 알 수 있게 둔다.
      first_name: patch["first_name"] ?? "—",
      last_name: patch["last_name"] ?? "—",
      manual_input: false,
      status: "Active",
    } as never).returning({ id: contactsTable.id });
    contactId = row!.id;
    created = true;
    void logAction({
      entityType: "contact", entityId: contactId, action: "CREATE",
      actorId: req.user?.id ?? null,
      newValue: { from_application_link: link.id },
    });
  }

  await db.update(tenantAccessLinksTable)
    .set({ contact_id: contactId, updated_at: new Date() })
    .where(eq(tenantAccessLinksTable.id, link.id));

  void appendLinkAudit(link.id, {
    event: "applied",
    actor: req.user?.id ?? null,
    contact_id: contactId,
    created,
    fields: Object.keys(patch),
  });

  res.json({ success: true, data: { contact_id: contactId, created, contact: Object.keys(patch) } });
}

/**
 * 제출된 입주 신청서를 실제 레코드에 반영한다. 관리자가 내용을 보고 누르는
 * 버튼이며, 반영 후에도 제출 원본은 링크에 남는다(무엇을 언제 받았는지가 증거다).
 */
adminRouter.post("/v1/tenant-links/:id/apply", async (req, res): Promise<void> => {
  try {
    const [link] = await db.select().from(tenantAccessLinksTable)
      .where(eq(tenantAccessLinksTable.id, Number(req.params.id))).limit(1);
    if (!link) { fail(res, 404, "NOT_FOUND", "링크를 찾을 수 없습니다."); return; }
    if (link.kind === "application") { await applyApplication(link, req, res); return; }
    if (link.kind !== "intake") { fail(res, 404, "NOT_FOUND", "입주 신청서를 찾을 수 없습니다."); return; }

    const subs = Array.isArray(link.submissions) ? link.submissions : [];
    const latest = [...subs].reverse().find((s: any) => s?.event === "intake") as any;
    if (!latest) { fail(res, 409, "NO_SUBMISSION", "아직 제출된 내용이 없습니다."); return; }
    const answers = (latest.answers ?? {}) as Record<string, unknown>;

    const contactPatch: Record<string, unknown> = {};
    for (const f of INTAKE_CONTACT_FIELDS) {
      const v = answers[f];
      if (typeof v === "string" && v.trim()) contactPatch[f] = v.trim();
    }
    const contractPatch: Record<string, unknown> = {};
    for (const f of INTAKE_CONTRACT_FIELDS) {
      const v = answers[f];
      if (typeof v === "string") contractPatch[f] = v.trim() || null;
    }

    if (link.contact_id && Object.keys(contactPatch).length) {
      await db.update(contactsTable)
        .set({ ...contactPatch, updated_at: new Date() } as never)
        .where(eq(contactsTable.id, link.contact_id));
      void logAction({
        entityType: "contact", entityId: link.contact_id, action: "UPDATE",
        actorId: (req as any).user?.id ?? null,
        newValue: { intake_applied: Object.keys(contactPatch) },
      });
    }
    if (Object.keys(contractPatch).length) {
      await db.update(contractsTable)
        .set({ ...contractPatch, updated_at: new Date() } as never)
        .where(eq(contractsTable.id, link.context_id));
      void logAction({
        entityType: "contract", entityId: link.context_id, action: "UPDATE",
        actorId: (req as any).user?.id ?? null,
        newValue: { intake_applied: Object.keys(contractPatch) },
      });
    }

    void appendLinkAudit(link.id, {
      event: "applied",
      actor: (req as any).user?.id ?? null,
      fields: [...Object.keys(contactPatch), ...Object.keys(contractPatch)],
    });

    res.json({ success: true, data: { contact: Object.keys(contactPatch), contract: Object.keys(contractPatch) } });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

/* ── 계약 온보딩 현황 ────────────────────────────────────────────────────── */

/**
 * 계약 한 건의 온보딩 단계를 한 번에 답한다. 관리자 상세 화면이 이 응답 하나로
 * "지금 어디까지 갔고, 다음에 뭘 보내야 하는지"를 그린다. 각 단계는 서로 다른
 * 원장에 살아 있어서(서명 요청 / 점검표 / 청구서 / 링크 원장) 화면이 네 군데를
 * 따로 물으면 순서를 맞추기 어렵다.
 */
adminRouter.get("/v1/contracts/:id/onboarding", async (req, res): Promise<void> => {
  try {
    const id = Number(req.params.id);
    const [contract] = await db.select().from(contractsTable).where(eq(contractsTable.id, id)).limit(1);
    if (!contract) { fail(res, 404, "NOT_FOUND", "계약을 찾을 수 없습니다."); return; }

    const [signings, docLinks, intakeLinks, inspections, invoices, settlements] = await Promise.all([
      db.select().from(contractSigningRequestsTable)
        .where(and(
          eq(contractSigningRequestsTable.context_type, "contract"),
          eq(contractSigningRequestsTable.context_id, id),
        ))
        .orderBy(desc(contractSigningRequestsTable.id)),
      listTenantLinks("doc_request", "contract", id),
      listTenantLinks("intake", "contract", id),
      db.select().from(conditionReportsTable)
        .where(eq(conditionReportsTable.contract_id, id))
        .orderBy(desc(conditionReportsTable.id)),
      db.select().from(invoicesTable)
        .where(and(eq(invoicesTable.contract_id, id), isNull(invoicesTable.deleted_at)))
        .orderBy(desc(invoicesTable.id)),
      db.select().from(depositSettlementsTable)
        .where(eq(depositSettlementsTable.contract_id, id))
        .orderBy(desc(depositSettlementsTable.id)),
    ]);

    const payLinks = invoices.length
      ? await db.select().from(tenantAccessLinksTable)
          .where(and(
            eq(tenantAccessLinksTable.kind, "invoice_pay"),
            eq(tenantAccessLinksTable.context_type, "invoice"),
            inArray(tenantAccessLinksTable.context_id, invoices.map((i) => i.id)),
          ))
          .orderBy(desc(tenantAccessLinksTable.id))
      : [];

    const settlementSignings = settlements.length
      ? await db.select().from(contractSigningRequestsTable)
          .where(and(
            eq(contractSigningRequestsTable.context_type, "deposit_settlement"),
            inArray(contractSigningRequestsTable.context_id, settlements.map((s) => s.id)),
          ))
          .orderBy(desc(contractSigningRequestsTable.id))
      : [];

    const signed = signings.find((s) => s.status === "signed") ?? null;
    const pendingSign = signings.find((s) => s.status === "pending") ?? null;
    const moveIn = inspections.find((r) => r.phase === "move_in") ?? null;
    const moveOut = inspections.find((r) => r.phase === "move_out") ?? null;
    const docLink = docLinks[0] ?? null;
    const intakeLink = intakeLinks[0] ?? null;
    const unpaid = invoices.filter((i) => i.status !== "Paid" && i.status !== "Void");
    const settlement = settlements[0] ?? null;
    const settlementSigned = settlementSignings.find((s) => s.status === "signed") ?? null;
    const settlementPending = settlementSignings.find((s) => s.status === "pending") ?? null;

    const steps = [
      {
        key: "contract_sign",
        label: "계약서 전자서명",
        state: signed ? "done" : pendingSign ? "sent" : "todo",
        at: signed?.signed_at ?? null,
        link: pendingSign ? `${tenantLinkBase()}/sign/${pendingSign.token}` : null,
        detail: contract.contract_ref,
      },
      {
        key: "intake",
        label: "입주 신청서",
        state: intakeLink?.status === "completed" ? "done" : intakeLink ? "sent" : "todo",
        at: intakeLink?.completed_at ?? null,
        link: intakeLink ? tenantLinkUrl(intakeLink.kind, intakeLink.token) : null,
        detail: null,
      },
      {
        key: "documents",
        label: "서류 제출",
        state: docLink?.status === "completed" ? "done" : docLink ? "sent" : "todo",
        at: docLink?.completed_at ?? null,
        link: docLink ? tenantLinkUrl(docLink.kind, docLink.token) : null,
        // 숫자만 돌려주고 문장은 화면이 만든다 — 어드민은 6개 언어로 도는데
        // 서버가 한국어 문장을 박아 보내면 영어 화면에 한국어가 섞인다.
        detail: null,
        counts: docLink
          ? { submitted: submittedCount(docLink), total: (docLink.payload as any)?.items?.length ?? 0 }
          : null,
      },
      {
        key: "move_in_inspection",
        label: "입주 세대점검",
        state: moveIn
          ? (["tenant_agreed", "finalized", "disputed"].includes(moveIn.status) ? "done" : moveIn.sign_token ? "sent" : "todo")
          : "todo",
        at: moveIn?.tenant_responded_at ?? null,
        link: moveIn?.sign_token ? `${tenantLinkBase()}/inspection/${moveIn.sign_token}` : null,
        detail: moveIn?.report_ref ?? null,
      },
      {
        key: "billing",
        label: "청구 · 납부",
        state: invoices.length === 0 ? "todo" : unpaid.length === 0 ? "done" : payLinks.length ? "sent" : "todo",
        at: null,
        link: payLinks[0] ? tenantLinkUrl(payLinks[0].kind, payLinks[0].token) : null,
        detail: null,
        counts: invoices.length ? { unpaid: unpaid.length, total: invoices.length } : null,
      },
      {
        key: "move_out_inspection",
        label: "퇴거 세대점검",
        state: moveOut
          ? (["tenant_agreed", "finalized", "disputed"].includes(moveOut.status) ? "done" : moveOut.sign_token ? "sent" : "todo")
          : "todo",
        at: moveOut?.tenant_responded_at ?? null,
        link: moveOut?.sign_token ? `${tenantLinkBase()}/inspection/${moveOut.sign_token}` : null,
        detail: moveOut?.report_ref ?? null,
      },
      {
        key: "settlement",
        label: "퇴거 정산 확인",
        state: settlementSigned ? "done" : settlementPending ? "sent" : "todo",
        at: settlementSigned?.signed_at ?? null,
        link: settlementPending ? `${tenantLinkBase()}/sign/${settlementPending.token}` : null,
        detail: settlement?.settlement_ref ?? null,
      },
    ];

    res.json({
      success: true,
      data: {
        contract_ref: contract.contract_ref,
        steps,
        pending_submissions: [
          ...payLinks.filter((l) => l.status === "completed").map((l) => ({ kind: l.kind, id: l.id })),
          ...docLinks.filter((l) => submittedCount(l) > 0 && l.status !== "completed").map((l) => ({ kind: l.kind, id: l.id })),
        ],
      },
    });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

function tenantLinkBase(): string {
  // tenantLinkUrl 이 붙이는 것과 같은 기준 주소. 서명·점검 링크는 이 라우터가
  // 발급하지 않으므로(각자의 원장이 있다) 경로만 여기서 조립한다.
  return tenantLinkUrl("invoice_pay", "").replace(/\/pay\/$/, "");
}

function submittedCount(link: { submissions: unknown }): number {
  const list = Array.isArray(link.submissions) ? link.submissions : [];
  return new Set(list.filter((s: any) => s?.doc_key).map((s: any) => s.doc_key)).size;
}

/**
 * 계약의 임차인 연락처. 계정의 대표 연락처 슬롯이 1순위이고, 비어 있으면
 * account_contacts 에 걸린 사람 중 첫 명을 쓴다 — 신분증이 붙을 자리이므로
 * "누구인지" 가 확실해야 한다.
 */
async function tenantContactId(contract: { tenant_account_id: number | null }): Promise<number | null> {
  const accountId = contract.tenant_account_id;
  if (!accountId) return null;
  const [acc] = await db
    .select({ primary: accountsTable.primary_contact_id, secondary: accountsTable.secondary_contact_id })
    .from(accountsTable).where(eq(accountsTable.id, accountId)).limit(1);
  if (acc?.primary) return acc.primary;
  if (acc?.secondary) return acc.secondary;
  const [linked] = await db
    .select({ id: accountContactsTable.contact_id })
    .from(accountContactsTable)
    .where(eq(accountContactsTable.account_id, accountId))
    .orderBy(accountContactsTable.id)
    .limit(1);
  return linked?.id ?? null;
}

async function contactBrief(id: number): Promise<{ name: string | null; email: string | null } | null> {
  const [row] = await db
    .select({ first: contactsTable.first_name, last: contactsTable.last_name, email: contactsTable.email })
    .from(contactsTable).where(eq(contactsTable.id, id)).limit(1);
  if (!row) return null;
  return { name: formatPersonName(row.first, row.last) || null, email: row.email ?? null };
}

/** 링크 한 건을 그 종류에 맞는 문안으로 메일 발송한다. */
async function emailForLink(
  link: { id: number; kind: string; token: string; context_type: string; context_id: number; payload: unknown; expires_at: Date | null },
  to: string,
  lang?: string | null,
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const payload = (link.payload ?? {}) as Record<string, any>;
  const url = tenantLinkUrl(link.kind, link.token);
  const docLang = normalizeLang(lang ?? undefined);

  if (link.kind === "invoice_pay") {
    return sendTenantLinkEmail({
      kind: "invoice_pay",
      to,
      toName: payload.account_name ?? null,
      url,
      ref: payload.invoice_ref ?? `INV-${link.context_id}`,
      amount: formatDocMoney(payload.amount ?? null, payload.currency ?? null),
      dueDate: payload.due_date ?? null,
      expiresAt: link.expires_at,
      lang: docLang,
    });
  }
  if (link.kind === "application") {
    return sendTenantLinkEmail({
      kind: "application",
      to,
      toName: payload.tenant_name ?? null,
      url,
      ref: payload.lead_ref ?? `LEAD-${link.context_id}`,
      expiresAt: link.expires_at,
      lang: docLang,
    });
  }
  if (link.kind === "intake") {
    return sendTenantLinkEmail({
      kind: "intake",
      to,
      toName: payload.tenant_name ?? null,
      url,
      ref: payload.contract_ref ?? `CTR-${link.context_id}`,
      expiresAt: link.expires_at,
      lang: docLang,
    });
  }
  return sendTenantLinkEmail({
    kind: "doc_request",
    to,
    toName: payload.tenant_name ?? null,
    url,
    ref: payload.contract_ref ?? `CTR-${link.context_id}`,
    items: (payload.items ?? []).map((i: any) => `${i.label}${i.required ? "" : " (선택)"}`),
    expiresAt: link.expires_at,
    lang: docLang,
  });
}

/* ═══════════════════════════════════════════════════════════════════════════
   PUBLIC — 토큰 링크 (로그인 없음)
   ═══════════════════════════════════════════════════════════════════════════ */

/* ── 청구서 조회 + 입금 통보 ─────────────────────────────────────────────── */

publicRouter.get("/v1/public/invoice-pay/:token", async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "invoice_pay", {
      ip: clientIp(req), userAgent: String(req.headers["user-agent"] ?? "").slice(0, 500),
    });
    if ("failure" in found) { failLink(res, found.failure); return; }
    const { link } = found;

    const lang = normalizeLang(link.lang ?? undefined) || reqLang(req);
    const summary = await invoiceSummary(link.context_id, lang);
    if (!summary?.row) { failLink(res, "not_found"); return; }
    const { doc, row } = summary;
    const company = await resolveCompanyInfo(lang);

    res.json({
      success: true,
      data: {
        status: link.status,
        lang,
        invoice: {
          invoice_ref: doc.invoice_ref,
          status: row.status,
          paid: row.status === "Paid",
          amount: doc.amount,
          tax_amount: doc.tax_amount,
          total_amount: doc.total_amount ?? doc.amount,
          currency: doc.currency,
          due_date: doc.due_date,
          description: doc.description,
          billing_period: doc.billing_period,
          account_name: doc.account_name,
          line_items: doc.line_items,
        },
        bank_account: doc.bank_account ?? null,
        company: { name: company.tradingName || company.legalName, phone: company.phone ?? null, email: company.email ?? null },
        // 이미 남긴 입금 통보 — 다시 열었을 때 "보냈다"는 사실이 보여야 한다.
        notices: (Array.isArray(link.submissions) ? link.submissions : []).filter((s: any) => s?.event === "paid_notice"),
      },
    });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

/** 토큰으로 여는 청구서 PDF — 로그인 없이 내려받아 보관할 수 있어야 한다. */
publicRouter.get("/v1/public/invoice-pay/:token/document.pdf", async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "invoice_pay", { markViewed: false });
    if ("failure" in found) { res.status(404).send("Not found"); return; }
    const lang = normalizeLang(found.link.lang ?? undefined) || reqLang(req);
    const doc = await buildInvoiceDocInput(found.link.context_id, lang);
    if (!doc) { res.status(404).send("Not found"); return; }
    const terms = await resolveTemplateBody("pdf", "pdf.invoice", lang, {
      ref: doc.invoice_ref, due_date: doc.due_date ?? "",
    });
    const asHtml = req.query.format === "html";
    // 세입자도 청구 근거(영수증·견적서)를 같은 문서에서 본다.
    const evidence = await loadInvoiceEvidence(found.link.context_id);
    const html = buildInvoiceHtml(doc, await resolveCompanyInfo(lang), !asHtml, lang, terms, evidence);
    if (asHtml) { res.type("html").send(html); return; }
    void appendLinkAudit(found.link.id, { event: "pdf_downloaded", ip: clientIp(req) });
    await sendPdf(res, html, await invoiceFilename(found.link.context_id, doc, "invoice"), evidence);
  } catch (err: any) {
    res.status(500).send("Failed to render document");
  }
});

/**
 * 입금했다는 통보. 청구서 상태를 바꾸지는 않는다 — 수납 확인은 통장을 보는
 * 사람이 하는 일이고, 여기서 자동으로 Paid 로 넘기면 미입금 건이 장부에서
 * 사라진다. 이 기록은 관리자 대기열에 뜨고, 확인 후 기존 수납 처리로 닫는다.
 */
publicRouter.post("/v1/public/invoice-pay/:token/paid-notice", async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "invoice_pay", { markViewed: false });
    if ("failure" in found) { failLink(res, found.failure); return; }
    const { link } = found;

    const payerName = String(req.body?.payer_name ?? "").trim().slice(0, 120);
    if (!payerName) { fail(res, 400, "NO_PAYER", "입금자명을 입력해 주세요."); return; }
    const paidOn = String(req.body?.paid_on ?? "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn)) { fail(res, 400, "BAD_DATE", "입금일을 선택해 주세요."); return; }

    const ip = clientIp(req);
    await appendLinkSubmission(link.id, {
      event: "paid_notice",
      payer_name: payerName,
      paid_on: paidOn,
      amount: req.body?.amount != null ? String(req.body.amount) : null,
      memo: typeof req.body?.memo === "string" ? req.body.memo.slice(0, 500) : null,
      ip,
    });
    await markTenantLinkCompleted(link.id);
    void appendLinkAudit(link.id, { event: "paid_notice", ip, payer_name: payerName });
    void logAction({
      entityType: "invoice", entityId: link.context_id, action: "UPDATE",
      ipAddress: ip,
      newValue: { tenant_paid_notice: { payer_name: payerName, paid_on: paidOn } },
    });

    res.json({ success: true, message: "입금 확인 요청이 접수되었습니다. 확인 후 영수증을 보내드리겠습니다." });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

/* ── 서류 제출 ───────────────────────────────────────────────────────────── */

function docRequestView(link: any) {
  const payload = (link.payload ?? {}) as Record<string, any>;
  const submissions = Array.isArray(link.submissions) ? link.submissions : [];
  const items = (payload.items ?? []) as RequestedDoc[];
  return {
    status: link.status,
    contract_ref: payload.contract_ref ?? null,
    tenant_name: payload.tenant_name ?? null,
    note: payload.note ?? null,
    items: items.map((it) => {
      const mine = submissions.filter((s: any) => s?.doc_key === it.key);
      return {
        ...it,
        submitted: mine.length > 0,
        files: mine.map((s: any) => ({ file_name: s.file_name, at: s.at })),
      };
    }),
  };
}

publicRouter.get("/v1/public/doc-requests/:token", async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "doc_request", {
      ip: clientIp(req), userAgent: String(req.headers["user-agent"] ?? "").slice(0, 500),
    });
    if ("failure" in found) { failLink(res, found.failure); return; }
    res.json({ success: true, data: docRequestView(found.link) });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

publicRouter.post("/v1/public/doc-requests/:token/upload", upload.single("file"), async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "doc_request", { markViewed: false });
    if ("failure" in found) { failLink(res, found.failure); return; }
    const { link } = found;
    if (link.status === "completed") { fail(res, 409, "COMPLETED", "이미 제출이 완료되었습니다."); return; }

    const file = req.file;
    if (!file) { fail(res, 400, "NO_FILE", "파일이 없습니다."); return; }
    if (!isCloudinaryConfigured()) { fail(res, 503, "NOT_CONFIGURED", "파일 업로드가 설정되지 않았습니다."); return; }

    const payload = (link.payload ?? {}) as Record<string, any>;
    const items = (payload.items ?? []) as RequestedDoc[];
    const item = items.find((i) => i.key === String(req.body?.doc_key ?? ""));
    if (!item) { fail(res, 400, "UNKNOWN_DOC", "요청 목록에 없는 서류입니다."); return; }

    // 신분증류는 사람(연락처)에, 나머지는 계약에 붙는다 — 보존기간이 다르다.
    const personOnly = !!REQUESTABLE_DOC_TYPES[item.doc_type]?.personOnly;
    const entityType = personOnly ? "contact" : "contract";
    const entityId = personOnly ? link.contact_id : link.context_id;
    if (!entityId) { fail(res, 409, "NO_TARGET", "제출 대상을 찾을 수 없습니다. 담당자에게 문의해 주세요."); return; }

    const fileName = decodeUploadFilename(file.originalname).slice(0, 255);
    const up = await uploadPrivateToCloudinary(file.buffer, {
      folder: cldFolder(await resolveDocFolder(entityType, entityId)),
      resource_type: "auto",
    });
    const [row] = await db.insert(documentsTable).values({
      entity_type: entityType,
      entity_id: entityId,
      doc_type: item.doc_type,
      file_name: fileName,
      file_size: file.size,
      mime_type: file.mimetype.slice(0, 100),
      cloudinary_public_id: up.public_id,
      resource_type: up.resource_type,
      // 세입자가 올린 파일은 무엇으로 요청받았는지가 곧 제목이다("재직증명서").
      title: item.label,
      doc_year: new Date().getFullYear(),
      uploaded_by_type: "Tenant",
      retention_until: calcRetentionDate(item.doc_type),
    } as never).returning();

    await appendLinkSubmission(link.id, {
      doc_key: item.key,
      doc_type: item.doc_type,
      label: item.label,
      document_id: row?.id ?? null,
      file_name: fileName,
      ip: clientIp(req),
    });
    void appendLinkAudit(link.id, { event: "uploaded", doc_key: item.key, file_name: fileName });
    void logAction({
      entityType: `${entityType}_document`, entityId, action: "CREATE",
      ipAddress: clientIp(req),
      newValue: { file_name: fileName, doc_type: item.doc_type, via: "tenant_link" },
    });

    res.status(201).json({ success: true, data: { doc_key: item.key, file_name: fileName } });
  } catch (err: any) {
    console.error("[tenant-links] upload failed:", err);
    fail(res, 500, "UPLOAD_FAILED", err.message ?? "업로드에 실패했습니다.");
  }
});

/** 제출 마감 — 필수 서류가 모두 올라왔을 때만 닫는다. */
publicRouter.post("/v1/public/doc-requests/:token/submit", async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "doc_request", { markViewed: false });
    if ("failure" in found) { failLink(res, found.failure); return; }
    const { link } = found;

    const view = docRequestView(link);
    const missing = view.items.filter((i) => i.required && !i.submitted);
    if (missing.length) {
      fail(res, 400, "MISSING_REQUIRED", `아직 제출되지 않은 필수 서류가 있습니다: ${missing.map((m) => m.label).join(", ")}`);
      return;
    }
    await markTenantLinkCompleted(link.id);
    void appendLinkAudit(link.id, { event: "submitted", ip: clientIp(req) });
    void logAction({
      entityType: "contract", entityId: link.context_id, action: "UPDATE",
      ipAddress: clientIp(req), newValue: { tenant_documents_submitted: link.id },
    });
    res.json({ success: true, message: "서류 제출이 완료되었습니다. 감사합니다." });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

/* ── 임차 신청서 (계약 전) ───────────────────────────────────────────────── */

function applicationView(link: any) {
  const payload = (link.payload ?? {}) as Record<string, any>;
  const subs = Array.isArray(link.submissions) ? link.submissions : [];
  const latest = [...subs].reverse().find((x: any) => x?.event === "application");
  return {
    status: link.status,
    lead_ref: payload.lead_ref ?? null,
    tenant_name: payload.tenant_name ?? null,
    note: payload.note ?? null,
    // 이미 냈다면 그때 적은 값을 그대로 다시 보여 준다.
    values: { ...(payload.prefill ?? {}), ...((latest as any)?.answers ?? {}) },
    submitted: !!latest,
  };
}

publicRouter.get("/v1/public/apply/:token", async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "application", {
      ip: clientIp(req), userAgent: String(req.headers["user-agent"] ?? "").slice(0, 500),
    });
    if ("failure" in found) { failLink(res, found.failure); return; }
    res.json({ success: true, data: applicationView(found.link) });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

publicRouter.post("/v1/public/apply/:token/submit", async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "application", { markViewed: false });
    if ("failure" in found) { failLink(res, found.failure); return; }
    const { link } = found;

    const parsed = parseApplication((req.body ?? {}) as Record<string, unknown>);
    if (parsed.error) { fail(res, 400, parsed.error.code, parsed.error.message); return; }

    const ip = clientIp(req);
    await appendLinkSubmission(link.id, { event: "application", answers: parsed.answers, ip });
    await markTenantLinkCompleted(link.id);
    void appendLinkAudit(link.id, { event: "application_submitted", ip });
    void logAction({
      entityType: "lead", entityId: link.context_id, action: "UPDATE",
      ipAddress: ip, newValue: { tenant_application_submitted: link.id },
    });

    res.json({ success: true, message: "임차 신청서가 접수되었습니다. 담당자가 확인 후 연락드리겠습니다." });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

/** `date` 컬럼에 그대로 들어갈 수 있는 값만 통과시킨다. */
function asDate(v: string | undefined): string | null {
  return v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

/**
 * 홈페이지에 상시 열려 있는 신청 폼. 문의가 아직 없는 사람이 바로 낸다 —
 * 제출과 동시에 문의(lead)를 만들고, 토큰 링크로 들어온 신청과 같은 원장에
 * 같은 모양으로 기록한다. 관리자가 보는 화면과 승인 절차가 갈리지 않도록.
 */
publicRouter.post("/v1/public/tenant-applications", async (req, res): Promise<void> => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = parseApplication(body);
    if (parsed.error) { fail(res, 400, parsed.error.code, parsed.error.message); return; }
    const a = parsed.answers;

    const lead = await insertLeadWithGeneratedRef({
      first_name: a["first_name"] || "—",
      last_name: a["last_name"] || "—",
      email: a["email"]!,
      phone: a["mobile_number"] ?? null,
      nationality: a["nationality"] ?? null,
      lead_source: "Website",
      inquiry_type: "TenantApplication",
      lead_status: "New",
      message: a["note"] ?? null,
      preferred_space_type: a["preferred_space_type"] ?? null,
      preferred_check_in_date: asDate(a["preferred_move_in_date"]),
      manual_input: false,
      status: "Active",
    });

    const lang = normalizeLang(typeof body["lang"] === "string" ? (body["lang"] as string) : undefined);
    const link = await createTenantLink({
      kind: "application",
      contextType: "lead",
      contextId: lead.id,
      lang,
      sentTo: a["email"] ?? null,
      payload: {
        lead_ref: lead.lead_ref,
        tenant_name: formatPersonName(a["first_name"] ?? null, a["last_name"] ?? null) || null,
        source: "public_form",
      },
    });

    const ip = clientIp(req);
    await appendLinkSubmission(link.id, { event: "application", answers: a, ip });
    await markTenantLinkCompleted(link.id);
    void appendLinkAudit(link.id, { event: "application_submitted", ip, source: "public_form" });

    // 담당자 알림 — 실패해도 접수를 막지 않는다.
    void sendLeadNotificationEmail({
      leadRef: lead.lead_ref,
      inquiryType: "임차 신청서",
      firstName: a["first_name"] ?? "",
      lastName: a["last_name"] ?? "",
      email: a["email"]!,
      phone: a["mobile_number"] ?? null,
      message: a["note"] ?? null,
      description: APPLICATION_DETAIL_FIELDS
        .filter((f) => a[f])
        .map((f) => `${f}: ${a[f]}`)
        .join("\n") || null,
    }).catch((e) => console.error("[tenant-links] application notify failed:", e));

    res.status(201).json({
      success: true,
      data: { lead_ref: lead.lead_ref },
      message: "임차 신청서가 접수되었습니다. 담당자가 확인 후 연락드리겠습니다.",
    });
  } catch (err: any) {
    console.error("[tenant-links] public application failed:", err);
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

/* ── 입주 신청서 (세입자 기입) ───────────────────────────────────────────── */

function intakeView(link: any) {
  const payload = (link.payload ?? {}) as Record<string, any>;
  const subs = Array.isArray(link.submissions) ? link.submissions : [];
  const latest = [...subs].reverse().find((s: any) => s?.event === "intake");
  return {
    status: link.status,
    contract_ref: payload.contract_ref ?? null,
    tenant_name: payload.tenant_name ?? null,
    note: payload.note ?? null,
    // 이미 제출했다면 그때 낸 값을 그대로 다시 보여 준다 — 무엇을 냈는지 확인할
    // 수 없으면 세입자는 같은 것을 또 낸다.
    values: { ...(payload.prefill ?? {}), ...((latest as any)?.answers ?? {}) },
    submitted: !!latest,
  };
}

publicRouter.get("/v1/public/intake/:token", async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "intake", {
      ip: clientIp(req), userAgent: String(req.headers["user-agent"] ?? "").slice(0, 500),
    });
    if ("failure" in found) { failLink(res, found.failure); return; }
    res.json({ success: true, data: intakeView(found.link) });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

/**
 * 증명사진. 연락처 프로필 사진과 같은 저장 규칙(공개 CDN URL) — 목록·상세가
 * 그대로 그리는 이미지라 서명 URL 로 두면 화면마다 다시 서명해야 한다.
 * 신분증 사본과는 다른 물건이다(그쪽은 비공개 + 30일 보존).
 */
publicRouter.post("/v1/public/intake/:token/photo", upload.single("image"), async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "intake", { markViewed: false });
    if ("failure" in found) { failLink(res, found.failure); return; }
    const file = req.file;
    if (!file) { fail(res, 400, "NO_FILE", "사진이 없습니다."); return; }
    if (!file.mimetype.startsWith("image/")) { fail(res, 400, "NOT_IMAGE", "이미지 파일만 올릴 수 있습니다."); return; }
    if (!isCloudinaryConfigured()) { fail(res, 503, "NOT_CONFIGURED", "이미지 업로드가 설정되지 않았습니다."); return; }

    const result = await uploadToCloudinary(file.buffer, {
      folder: cldFolder("avatars"),
      transformation: [{ quality: "auto:good", fetch_format: "auto" }],
    });
    void appendLinkAudit(found.link.id, { event: "photo_uploaded", ip: clientIp(req) });
    res.status(201).json({ success: true, data: { url: result.secure_url, thumbnail_url: result.thumbnail_url } });
  } catch (err: any) {
    console.error("[tenant-links] intake photo failed:", err);
    fail(res, 500, "UPLOAD_FAILED", err.message ?? "업로드에 실패했습니다.");
  }
});

/** 세입자가 적어 보낸 값. 레코드 반영은 관리자가 확인 후 누른다. */
publicRouter.post("/v1/public/intake/:token/submit", async (req, res): Promise<void> => {
  try {
    const found = await resolveTenantLink(String(req.params.token), "intake", { markViewed: false });
    if ("failure" in found) { failLink(res, found.failure); return; }
    const { link } = found;

    const body = (req.body ?? {}) as Record<string, unknown>;
    const answers: Record<string, string> = {};
    for (const f of [...INTAKE_CONTACT_FIELDS, ...INTAKE_CONTRACT_FIELDS, "move_in_date", "note"] as string[]) {
      const v = body[f];
      if (typeof v === "string") answers[f] = v.slice(0, 500);
    }
    if (!answers["first_name"] && !answers["last_name"]) {
      fail(res, 400, "NO_NAME", "이름을 입력해 주세요."); return;
    }
    if (!answers["mobile_number"]) { fail(res, 400, "NO_PHONE", "연락처를 입력해 주세요."); return; }
    if (!answers["emergency_contact_name"] || !answers["emergency_contact_phone"]) {
      fail(res, 400, "NO_EMERGENCY", "비상 연락처를 입력해 주세요."); return;
    }

    const ip = clientIp(req);
    await appendLinkSubmission(link.id, { event: "intake", answers, ip });
    await markTenantLinkCompleted(link.id);
    void appendLinkAudit(link.id, { event: "intake_submitted", ip });
    void logAction({
      entityType: "contract", entityId: link.context_id, action: "UPDATE",
      ipAddress: ip, newValue: { tenant_intake_submitted: link.id },
    });

    res.json({ success: true, message: "입주 신청서가 제출되었습니다. 감사합니다." });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

/* ═══════════════════════════════════════════════════════════════════════════
   GUEST — 포털에 로그인한 세입자의 "해야 할 일"
   ═══════════════════════════════════════════════════════════════════════════
   링크는 메일·문자로 먼저 나가지만, 그 메일을 지웠거나 못 찾는 사람이 반드시
   있다. 포털에 들어온 세입자에게 같은 링크를 다시 보여 주는 자리 — 포털이 링크
   화면을 따로 복제하지 않고, 토큰 주소로 그대로 보낸다(기록이 한 곳에 남는다). */

guestRouter.get("/v1/guest/onboarding", async (req, res): Promise<void> => {
  try {
    const accountId = (req as any).guest?.account_id ?? null;
    if (!accountId) { res.json({ success: true, data: { tasks: [] } }); return; }

    const links = await db
      .select()
      .from(tenantAccessLinksTable)
      .where(and(
        eq(tenantAccessLinksTable.account_id, accountId),
        inArray(tenantAccessLinksTable.status, ["pending", "viewed"]),
      ))
      .orderBy(desc(tenantAccessLinksTable.id));

    // 서명 대기 — 계약서와 퇴거 정산 확인서. 둘 다 전자서명 원장에 있다.
    const contracts = await db
      .select({ id: contractsTable.id, ref: contractsTable.contract_ref })
      .from(contractsTable)
      .where(eq(contractsTable.tenant_account_id, accountId));
    const settlements = contracts.length
      ? await db.select({ id: depositSettlementsTable.id, ref: depositSettlementsTable.settlement_ref })
          .from(depositSettlementsTable)
          .where(inArray(depositSettlementsTable.contract_id, contracts.map((c) => c.id)))
      : [];

    const signings = (contracts.length || settlements.length)
      ? await db.select().from(contractSigningRequestsTable)
          .where(and(
            eq(contractSigningRequestsTable.status, "pending"),
            or(
              contracts.length
                ? and(eq(contractSigningRequestsTable.context_type, "contract"),
                      inArray(contractSigningRequestsTable.context_id, contracts.map((c) => c.id)))
                : undefined,
              settlements.length
                ? and(eq(contractSigningRequestsTable.context_type, "deposit_settlement"),
                      inArray(contractSigningRequestsTable.context_id, settlements.map((s) => s.id)))
                : undefined,
            ),
          ))
      : [];

    const refFor = (ctx: string, id: number) =>
      (ctx === "contract" ? contracts.find((c) => c.id === id)?.ref : settlements.find((s) => s.id === id)?.ref) ?? null;

    res.json({
      success: true,
      data: {
        tasks: [
          ...links.map((l) => ({
            kind: l.kind,
            url: tenantLinkUrl(l.kind, l.token),
            ref: (l.payload as any)?.invoice_ref ?? (l.payload as any)?.contract_ref ?? null,
            due_date: (l.payload as any)?.due_date ?? null,
            expires_at: l.expires_at,
          })),
          ...signings.map((s) => ({
            kind: s.context_type === "deposit_settlement" ? "settlement_sign" : "contract_sign",
            url: `${tenantLinkBase()}/sign/${s.token}`,
            ref: refFor(s.context_type, s.context_id),
            due_date: null,
            expires_at: s.expires_at,
          })),
        ],
      },
    });
  } catch (err: any) {
    fail(res, 500, "SERVER_ERROR", err.message);
  }
});

export { adminRouter as tenantLinksAdminRouter, publicRouter as tenantLinksPublicRouter, guestRouter as tenantLinksGuestRouter };
