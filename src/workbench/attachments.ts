import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { WorkbenchDatabase } from "./database";
import type { AttachmentRecord, PublicAttachmentRecord } from "./types";

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".json", ".yaml", ".yml", ".toml", ".csv", ".js", ".jsx", ".ts", ".tsx",
  ".mjs", ".cjs", ".py", ".rs", ".go", ".java", ".kt", ".kts", ".cs", ".cpp", ".c", ".h",
  ".hpp", ".html", ".css", ".scss", ".sql", ".sh", ".ps1", ".bat", ".cmd", ".xml",
]);

export class AttachmentError extends Error {
  constructor(message: string, readonly status: number, readonly code: string) {
    super(message);
  }
}

function safeFilename(value: string): string {
  const normalized = value.normalize("NFC").trim();
  if (!normalized || normalized.length > 180 || /[\0-\x1f\x7f<>:"|?*]/.test(normalized)
    || normalized.endsWith(".") || normalized.endsWith(" ")) {
    throw new AttachmentError("Attachment filename is invalid.", 400, "invalid_attachment_filename");
  }
  const portable = normalized.replaceAll("\\", "/");
  if (portable.includes("/") || basename(portable) !== portable || portable === "." || portable === "..") {
    throw new AttachmentError("Attachment filename must not contain a path.", 400, "invalid_attachment_filename");
  }
  if (!TEXT_EXTENSIONS.has(extname(portable).toLowerCase())) {
    throw new AttachmentError("This attachment type is not supported yet.", 415, "unsupported_attachment_type");
  }
  return portable;
}

export class AttachmentService {
  readonly root: string;

  constructor(readonly database: WorkbenchDatabase, root: string) {
    this.root = resolve(root);
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  store(input: { conversationId: string; filename: string; mimeType?: string; bytes: Uint8Array }): AttachmentRecord {
    if (!this.database.getConversation(input.conversationId)) {
      throw new AttachmentError("Conversation not found.", 404, "not_found");
    }
    if (input.bytes.byteLength === 0) throw new AttachmentError("Attachment is empty.", 400, "attachment_empty");
    if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new AttachmentError("Attachment is too large.", 413, "attachment_too_large");
    }
    const filename = safeFilename(input.filename);
    try { new TextDecoder("utf-8", { fatal: true }).decode(input.bytes); }
    catch { throw new AttachmentError("Attachment is not valid UTF-8 text.", 415, "invalid_attachment_encoding"); }
    if (input.bytes.includes(0)) {
      throw new AttachmentError("Binary attachments are not supported yet.", 415, "unsupported_attachment_type");
    }
    const id = randomUUID();
    const directory = join(this.root, input.conversationId, id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const storedPath = join(directory, filename);
    const temporaryPath = `${storedPath}.uploading`;
    try {
      writeFileSync(temporaryPath, input.bytes, { flag: "wx", mode: 0o600 });
      renameSync(temporaryPath, storedPath);
      return this.database.createAttachment({
        id,
        conversationId: input.conversationId,
        filename,
        storedPath,
        mimeType: input.mimeType?.trim() || "text/plain",
        sizeBytes: input.bytes.byteLength,
        sha256: createHash("sha256").update(input.bytes).digest("hex"),
      });
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  listPublic(conversationId: string): PublicAttachmentRecord[] {
    return this.database.listAttachments(conversationId).map(({ storedPath: _storedPath, ...record }) => record);
  }

  requireStored(record: AttachmentRecord): Uint8Array {
    const relativePath = relative(this.root, resolve(record.storedPath));
    if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) {
      throw new AttachmentError("Attachment storage boundary check failed.", 500, "attachment_storage_boundary");
    }
    if (!existsSync(record.storedPath)) throw new AttachmentError("Attachment file is unavailable.", 410, "attachment_missing");
    return readFileSync(record.storedPath);
  }
}
