/**
 * Private local records for triage: plans waiting to be applied, signed
 * receipts (what undo needs) and the audit log. Owner-only files. No message
 * bodies, subjects or snippets are written to the audit log: ids and label
 * states are enough to explain and reverse every change.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writePrivateFile } from '../private-file.js';

const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;

export interface AuditEntry {
  ts: string;
  kind: 'apply' | 'undo';
  dryRun: boolean;
  operationId: string;
  undoOf?: string;
  planId?: string;
  code?: string;
  mailbox: string;
  messageId: string;
  threadId?: string;
  actions?: string[];
  previousState?: string[];
  resultingState?: string[];
  rule?: string;
  approval?: { approverId: string; replyId: string; cardMessageId: string } | null;
  outcome: string;
  error?: string;
}

export class TriageStore {
  constructor(private readonly dir: string) {}

  private sub(name: string): string {
    const p = path.join(this.dir, name);
    fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    return p;
  }

  private file(kind: 'plans' | 'receipts' | 'undos', id: string): string {
    if (!SAFE_ID.test(id)) throw new Error(`[bad_request] Not a valid id: ${id.slice(0, 40)}`);
    return path.join(this.sub(kind), `${id}.json`);
  }

  private read<T>(kind: 'plans' | 'receipts' | 'undos', id: string): T | null {
    const f = this.file(kind, id);
    return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')) as T) : null;
  }

  private write(kind: 'plans' | 'receipts' | 'undos', id: string, value: unknown): void {
    const f = this.file(kind, id);
    const tmp = `${f}.tmp`;
    writePrivateFile(tmp, JSON.stringify(value, null, 1));
    fs.renameSync(tmp, f);
  }

  savePlan(id: string, rec: unknown): void {
    this.write('plans', id, rec);
  }
  loadPlan<T>(id: string): T | null {
    return this.read<T>('plans', id);
  }
  saveReceipt(id: string, rec: unknown): void {
    this.write('receipts', id, rec);
  }
  loadReceipt<T>(id: string): T | null {
    return this.read<T>('receipts', id);
  }
  saveUndo(id: string, rec: unknown): void {
    this.write('undos', id, rec);
  }

  audit(entries: AuditEntry[]): void {
    if (!entries.length) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const f = path.join(this.dir, 'audit.jsonl');
    fs.appendFileSync(f, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(f, 0o600);
    } catch {
      /* not POSIX */
    }
  }

  readAudit(): AuditEntry[] {
    const f = path.join(this.dir, 'audit.jsonl');
    if (!fs.existsSync(f)) return [];
    return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as AuditEntry);
  }
}
