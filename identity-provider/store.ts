import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ProviderError } from "./errors";

export type Decision = "approved" | "rejected";
export type ReviewStatus = "pending" | Decision;
type Role = "student" | "reviewer";

interface Evidence {
  studentName: string;
  subjectCommitment: string;
  evidence: string;
}

export interface Review {
  id: string;
  wallet: string;
  yearId: string;
  studentReference: string;
  studentName: string | null;
  subjectCommitment: string;
  status: ReviewStatus;
  revision: number;
  updatedAt: number;
  attestation: string | null;
}

interface Revision extends Evidence {
  studentReference: string;
  revision: number;
  createdAt: number;
}

interface AuditEntry {
  action: Decision | "issued";
  actor: string;
  revision: number;
  detail: string;
  createdAt: number;
}

interface Challenge {
  wallet: string;
  message: string;
}

export interface Session {
  actor: string;
  csrf: string;
}

export const SESSION_DURATION_MS = 8 * 60 * 60 * 1000;
const CHALLENGE_DURATION_MS = 5 * 60 * 1000;

export function openReviewDatabase(path: string) {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const file = openSync(path, "a", 0o600);
    try {
      if (process.platform !== "win32") fchmodSync(file, 0o600);
    } finally {
      closeSync(file);
    }
  }
  return new DatabaseSync(path);
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export class ReviewStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY, wallet TEXT NOT NULL, yearId TEXT NOT NULL,
        studentReference TEXT NOT NULL, studentName TEXT, subjectCommitment TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
        revision INTEGER NOT NULL, updatedAt INTEGER NOT NULL, attestation TEXT,
        UNIQUE (wallet, yearId)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS approved_commitment
        ON reviews(yearId, subjectCommitment) WHERE status = 'approved';
      CREATE TABLE IF NOT EXISTS evidence_revisions (
        reviewId TEXT NOT NULL REFERENCES reviews(id), revision INTEGER NOT NULL,
        studentReference TEXT NOT NULL, studentName TEXT, subjectCommitment TEXT NOT NULL,
        evidence TEXT NOT NULL, createdAt INTEGER NOT NULL, PRIMARY KEY (reviewId, revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS review_audit (
        id INTEGER PRIMARY KEY, reviewId TEXT NOT NULL REFERENCES reviews(id),
        action TEXT NOT NULL, actor TEXT NOT NULL, revision INTEGER NOT NULL,
        detail TEXT NOT NULL, createdAt INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS wallet_challenges (
        id TEXT PRIMARY KEY, wallet TEXT NOT NULL, message TEXT NOT NULL, expiresAt INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS identity_sessions (
        tokenHash TEXT PRIMARY KEY, role TEXT NOT NULL, actor TEXT NOT NULL,
        csrf TEXT NOT NULL, expiresAt INTEGER NOT NULL
      ) STRICT;
    `);
    for (const table of ["reviews", "evidence_revisions"] as const) {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!columns.some(column => column.name === "studentName")) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN studentName TEXT`);
      }
    }
    db.exec("DROP INDEX IF EXISTS approved_student");
  }

  createChallenge(wallet: string, origin: string) {
    const challengeId = randomUUID();
    const now = Date.now();
    const expiresAt = now + CHALLENGE_DURATION_MS;
    const message = [
      "Sign in to the Student Club identity provider.",
      `Origin: ${origin}`,
      `Wallet: ${wallet}`,
      `Challenge: ${challengeId}`,
      `Expires: ${new Date(expiresAt).toISOString()}`
    ].join("\n");
    this.db.prepare("DELETE FROM wallet_challenges WHERE expiresAt <= ?").run(now);
    this.db.prepare("INSERT INTO wallet_challenges VALUES (?, ?, ?, ?)").run(challengeId, wallet, message, expiresAt);
    return { challengeId, message };
  }

  challenge(id: string) {
    return this.db.prepare("SELECT wallet, message FROM wallet_challenges WHERE id = ? AND expiresAt > ?")
      .get(id, Date.now()) as Challenge | undefined;
  }

  startStudentSession(challengeId: string, wallet: string) {
    return this.transaction(() => {
      const consumed = this.db.prepare("DELETE FROM wallet_challenges WHERE id = ? AND wallet = ? AND expiresAt > ?")
        .run(challengeId, wallet, Date.now());
      if (consumed.changes === 0) throw new ProviderError(401, "Request a new wallet challenge.");
      return this.startSession("student", wallet);
    });
  }

  startSession(role: Role, actor: string) {
    const token = randomBytes(32).toString("hex");
    const now = Date.now();
    this.db.prepare("DELETE FROM identity_sessions WHERE expiresAt <= ?").run(now);
    this.db.prepare("INSERT INTO identity_sessions VALUES (?, ?, ?, ?, ?)")
      .run(hashToken(token), role, actor, randomBytes(32).toString("hex"), now + SESSION_DURATION_MS);
    return token;
  }

  session(role: Role, token: string) {
    return this.db.prepare("SELECT actor, csrf FROM identity_sessions WHERE role = ? AND tokenHash = ? AND expiresAt > ?")
      .get(role, hashToken(token), Date.now()) as Session | undefined;
  }

  endSession(role: Role, token: string) {
    this.db.prepare("DELETE FROM identity_sessions WHERE role = ? AND tokenHash = ?").run(role, hashToken(token));
  }

  getReview(id: string) {
    return this.db.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as Review | undefined;
  }

  studentReviews(wallet: string) {
    return this.db.prepare("SELECT * FROM reviews WHERE wallet = ? ORDER BY updatedAt DESC").all(wallet) as unknown as Review[];
  }

  queue(status: ReviewStatus) {
    return this.db.prepare("SELECT * FROM reviews WHERE status = ? ORDER BY updatedAt DESC").all(status) as unknown as Review[];
  }

  revisions(id: string) {
    return this.db.prepare("SELECT * FROM evidence_revisions WHERE reviewId = ? ORDER BY revision DESC")
      .all(id) as unknown as Revision[];
  }

  audit(id: string) {
    return this.db.prepare("SELECT * FROM review_audit WHERE reviewId = ? ORDER BY id DESC")
      .all(id) as unknown as AuditEntry[];
  }

  submit(wallet: string, yearId: string, evidence: Evidence) {
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM reviews WHERE wallet = ? AND yearId = ?")
        .get(wallet, yearId) as Review | undefined;
      if (existing && existing.status !== "pending") {
        throw new ProviderError(409, "A reviewer has already decided this review.");
      }

      const id = existing?.id ?? randomUUID();
      const revision = (existing?.revision ?? 0) + 1;
      const now = Date.now();
      const { studentName, subjectCommitment } = evidence;
      if (existing) {
        this.db.prepare("UPDATE reviews SET studentReference = ?, studentName = ?, subjectCommitment = ?, revision = ?, updatedAt = ? WHERE id = ?")
          .run(studentName, studentName, subjectCommitment, revision, now, id);
      } else {
        this.db.prepare(`
          INSERT INTO reviews
            (id, wallet, yearId, studentReference, studentName, subjectCommitment, status, revision, updatedAt, attestation)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)
        `).run(id, wallet, yearId, studentName, studentName, subjectCommitment, revision, now);
      }
      this.db.prepare(`
        INSERT INTO evidence_revisions
          (reviewId, revision, studentReference, studentName, subjectCommitment, evidence, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, revision, studentName, studentName, subjectCommitment, evidence.evidence, now);
      return { id, revision, status: "pending" as const };
    });
  }

  decide(review: Review, revision: number, decision: Decision, actor: string, reason: string) {
    this.transaction(() => {
      if (decision === "approved") {
        const conflict = this.db.prepare(`
          SELECT id FROM reviews WHERE yearId = ? AND status = 'approved' AND id != ?
            AND subjectCommitment = ?
        `).get(review.yearId, review.id, review.subjectCommitment);
        if (conflict) throw new ProviderError(409, "This student commitment is already approved for the year.");
      }
      const now = Date.now();
      const decided = this.db.prepare("UPDATE reviews SET status = ?, updatedAt = ? WHERE id = ? AND status = 'pending' AND revision = ?")
        .run(decision, now, review.id, revision);
      if (decided.changes === 0) throw new ProviderError(409, "Reload the latest review before recording a decision.");
      this.appendAudit(review, decision, actor, reason, now);
    });
  }

  recordIssuance(review: Review, payload: string, nonce: string, actor: string) {
    this.transaction(() => {
      const now = Date.now();
      const saved = this.db.prepare("UPDATE reviews SET attestation = ?, updatedAt = ? WHERE id = ? AND attestation IS ?")
        .run(payload, now, review.id, review.attestation);
      if (saved.changes !== 0) this.appendAudit(review, "issued", actor, `Nonce ${nonce}`, now);
    });
  }

  private appendAudit(review: Review, action: AuditEntry["action"], actor: string, detail: string, createdAt: number) {
    this.db.prepare("INSERT INTO review_audit (reviewId, action, actor, revision, detail, createdAt) VALUES (?, ?, ?, ?, ?, ?)")
      .run(review.id, action, actor, review.revision, detail, createdAt);
  }

  private transaction<Result>(operation: () => Result): Result {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
