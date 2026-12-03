/**
 * 청구서 첨부 증빙 — 영수증·견적서처럼 청구 금액의 근거가 되는 서류를 청구서와
 * 그 수납 영수증(청구서 영수증·청구서를 수납한 거래 영수증) 뒤에 함께 인쇄한다.
 * 견적서도 같은 방식으로 자기 첨부 증빙(entity_type=quote)을 뒤에 붙인다.
 *
 * 증빙은 청구서·견적서 상세의 "첨부 증빙" 패널(범용 /v1/documents)로
 * 올린다. 발송 동결 스냅숏(version 이 있는 행)은 청구서 자신이라 제외한다.
 *
 *  - 이미지(jpg/png/gif/webp): 청구서 뒤 "첨부 증빙" 쪽에 두 장씩 나란히 — 폰으로
 *    찍은 카드영수증 화면 크기 그대로 읽히도록 반 폭에 맞추고, 한 장이 한 쪽을
 *    넘지 않게 높이를 묶는다. data URI 로 넣어 크로미움이 외부 요청 없이 그린다.
 *  - PDF: 그 쪽들을 그대로 청구서 PDF 뒤에 잇는다(견적서 원본 등).
 *  - 그 밖(HEIC·엑셀 등): 인쇄할 수 없으므로 파일명만 목록에 남긴다.
 *
 * 증빙 하나를 못 받아 와도 청구서 발급은 막지 않는다 — 그 파일만 빠지고 로그를 남긴다.
 */
import { db, documentsTable } from "@workspace/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import { fetchPrivateAsset } from "../../utils/cloudinary";
import { escapeHtml } from "./theme";
import { t, type DocLang } from "./i18n";

const PRINTABLE_IMAGE = new Set(["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp"]);

export interface InvoiceEvidence {
  images: Array<{ name: string; src: string }>;
  pdfs: Uint8Array[];
  /** 인쇄할 수 없는 형식이라 이름만 남기는 파일. */
  skipped: string[];
}

export const NO_EVIDENCE: InvoiceEvidence = { images: [], pdfs: [], skipped: [] };

function kindOf(mime: string, fileName: string): "image" | "pdf" | "other" {
  const m = (mime || "").toLowerCase();
  if (PRINTABLE_IMAGE.has(m)) return "image";
  if (m === "application/pdf" || /\.pdf$/i.test(fileName)) return "pdf";
  return "other";
}

/** 청구서에 올린 증빙을 올린 순서대로 읽어 온다. */
export function loadInvoiceEvidence(invoiceId: number): Promise<InvoiceEvidence> {
  return loadEvidence("invoice", invoiceId);
}

/** 견적서에 올린 증빙을 올린 순서대로 읽어 온다. */
export function loadQuoteEvidence(quoteId: number): Promise<InvoiceEvidence> {
  return loadEvidence("quote", quoteId);
}

async function loadEvidence(entityType: "invoice" | "quote", entityId: number): Promise<InvoiceEvidence> {
  const rows = await db.select().from(documentsTable)
    .where(and(
      eq(documentsTable.entity_type, entityType),
      eq(documentsTable.entity_id, entityId),
      isNull(documentsTable.deleted_at),
      isNull(documentsTable.version),
    ))
    .orderBy(asc(documentsTable.created_at));
  if (!rows.length) return NO_EVIDENCE;

  const out: InvoiceEvidence = { images: [], pdfs: [], skipped: [] };
  for (const doc of rows) {
    const kind = kindOf(doc.mime_type, doc.file_name);
    if (kind === "other") { out.skipped.push(doc.file_name); continue; }
    const ext = doc.file_name.includes(".") ? doc.file_name.split(".").pop()! : "";
    try {
      const asset = await fetchPrivateAsset(doc.cloudinary_public_id, {
        format: doc.resource_type === "raw" ? "" : ext,
        resourceType: doc.resource_type,
      });
      if (kind === "image") {
        const mime = doc.mime_type === "image/jpg" ? "image/jpeg" : doc.mime_type;
        out.images.push({ name: doc.file_name, src: `data:${mime};base64,${asset.buffer.toString("base64")}` });
      } else {
        out.pdfs.push(new Uint8Array(asset.buffer));
      }
    } catch (err) {
      console.error(`[invoiceEvidence] ${doc.file_name} 불러오기 실패:`, (err as Error)?.message ?? err);
      out.skipped.push(doc.file_name);
    }
  }
  return out;
}

/** 청구서 본문 뒤에 붙는 "첨부 증빙" 쪽. 이미지·건너뛴 파일이 없으면 빈 문자열. */
export function renderEvidenceSection(ev: InvoiceEvidence, lang: DocLang): string {
  if (!ev.images.length && !ev.skipped.length) return "";
  const cells = ev.images.map((img, i) => `
      <figure style="margin:0;break-inside:avoid;page-break-inside:avoid;display:flex;flex-direction:column;align-items:center;">
        <img src="${img.src}" alt="${escapeHtml(img.name)}"
          style="display:block;max-width:100%;max-height:880px;width:auto;height:auto;border:1px solid #e5e7eb;border-radius:4px;" />
        <figcaption style="font-size:11px;color:#888;margin-top:6px;text-align:center;word-break:break-all;">${i + 1}. ${escapeHtml(img.name)}</figcaption>
      </figure>`).join("");
  const skipped = ev.skipped.length
    ? `<div style="font-size:12px;color:#888;margin-top:16px;">${t(lang, "evidence.notPrintable")}: ${ev.skipped.map(escapeHtml).join(", ")}</div>`
    : "";
  return `
    <div style="page-break-before:always;break-before:page;">
      <h3 style="margin:0 0 12px;">${t(lang, "evidence.heading")}</h3>
      ${cells ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:20px;align-items:start;">${cells}</div>` : ""}
      ${skipped}
    </div>`;
}

/** 청구서 PDF 뒤에 PDF 증빙을 잇는다. 읽을 수 없는 PDF 는 건너뛴다. */
export async function appendEvidencePdfs(pdf: Buffer, ev: InvoiceEvidence): Promise<Buffer> {
  if (!ev.pdfs.length) return pdf;
  const { PDFDocument } = await import("pdf-lib");
  const out = await PDFDocument.load(pdf);
  for (const part of ev.pdfs) {
    try {
      const src = await PDFDocument.load(part, { ignoreEncryption: true });
      const pages = await out.copyPages(src, src.getPageIndices());
      for (const p of pages) out.addPage(p);
    } catch (err) {
      console.error("[invoiceEvidence] PDF 증빙 병합 실패:", (err as Error)?.message ?? err);
    }
  }
  return Buffer.from(await out.save());
}
