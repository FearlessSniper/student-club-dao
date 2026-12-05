import express, { type CookieOptions, type NextFunction, type Request, type Response } from "express";
import { createHash, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getAddress, isAddress, MaxUint256, parseEther, verifyMessage, ZeroAddress } from "ethers";
import { AttestationIssuer, SEMAPHORE_FIELD_SIZE } from "./attestations";
import { ProviderError } from "./errors";
import type { ProposalChain } from "./proposals";
import { ReviewStore, SESSION_DURATION_MS, type Review } from "./store";
import {
  errorPage, reviewerDetailPage, reviewerLoginPage, reviewerQueuePage
} from "./views";

interface ProviderOptions {
  database: DatabaseSync;
  origin: string;
  frontendOrigin: string;
  reviewerUsername: string;
  reviewerPassword: string;
  issuer: AttestationIssuer;
  proposals?: ProposalChain;
}

const studentCookie = "identity_student";
const reviewerCookie = "identity_reviewer";

function cookieToken(request: Request, name: string) {
  for (const part of (request.get("cookie") ?? "").split(";")) {
    const [key, value] = part.trim().split("=", 2);
    if (key === name && /^[a-f0-9]{64}$/.test(value ?? "")) return value;
  }
  return "";
}

function safeEqual(left: string, right: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

function requiredText(value: unknown, label: string, maxLength: number) {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new ProviderError(400, `${label} must contain between 1 and ${maxLength} characters.`);
  }
  return value.trim();
}

function publicReview(review: Review) {
  return {
    reviewId: review.id,
    yearId: review.yearId,
    status: review.status,
    revision: review.revision,
    attestationIssued: review.attestation !== null
  };
}

function proposalId(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{0,77}$/.test(value) || BigInt(value) > MaxUint256) {
    throw new ProviderError(404, "Proposal not found.");
  }
  return BigInt(value);
}

function voteId(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{0,77}$/.test(value) || BigInt(value) > MaxUint256) {
    throw new ProviderError(404, "Vote not found.");
  }
  return BigInt(value);
}

function semaphoreProof(value: unknown, expectedVoteId: bigint, expectedChoice: number) {
  if (!value || typeof value !== "object") throw new ProviderError(400, "A valid Semaphore proof is required.");
  const input = value as Record<string, unknown>;
  const uint = (field: unknown, label: string) => {
    if (typeof field !== "string" || !/^\d+$/.test(field) || BigInt(field) > MaxUint256) {
      throw new ProviderError(400, `The Semaphore proof has an invalid ${label}.`);
    }
    return BigInt(field);
  };
  const merkleTreeDepth = input.merkleTreeDepth;
  if (typeof merkleTreeDepth !== "number" || !Number.isInteger(merkleTreeDepth) ||
    merkleTreeDepth < 1 || merkleTreeDepth > 32) {
    throw new ProviderError(400, "The Semaphore proof has an invalid tree depth.");
  }
  if (!Array.isArray(input.points) || input.points.length !== 8) {
    throw new ProviderError(400, "The Semaphore proof has invalid proof points.");
  }
  const proof = {
    merkleTreeDepth,
    merkleTreeRoot: uint(input.merkleTreeRoot, "root"),
    nullifier: uint(input.nullifier, "nullifier"),
    message: uint(input.message, "message"),
    scope: uint(input.scope, "scope"),
    points: input.points.map((point, index) => uint(point, `point ${index + 1}`))
  };
  if (proof.message !== BigInt(expectedChoice) || proof.scope !== expectedVoteId) {
    throw new ProviderError(400, "The Semaphore proof does not match this vote and choice.");
  }
  return proof;
}

function usernameHandle(value: unknown) {
  const handle = requiredText(value, "Username", 31);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(handle)) {
    throw new ProviderError(400, "Use 1–31 letters, numbers, hyphens, or underscores for your public username.");
  }
  return handle.toLowerCase();
}

export function createIdentityProvider(options: ProviderOptions) {
  const { issuer, proposals } = options;
  const store = new ReviewStore(options.database);
  const origin = new URL(options.origin);
  const frontendOrigin = new URL(options.frontendOrigin).origin;
  const cookieOptions: CookieOptions = {
    httpOnly: true,
    sameSite: origin.protocol === "https:" ? "none" : "strict",
    secure: origin.protocol === "https:",
    path: "/"
  };
  const reviewerCookieOptions: CookieOptions = { ...cookieOptions, sameSite: "strict" };
  const app = express();
  app.disable("x-powered-by");
  app.use((request, response, next) => {
    response.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff"
    });
    if (request.get("host") !== origin.host) return next(new ProviderError(403, "Unexpected host."));
    const requestOrigin = request.get("origin");
    const studentApi = request.path === "/api/student" || request.path.startsWith("/api/student/");
    if (studentApi && requestOrigin && requestOrigin !== origin.origin && requestOrigin !== frontendOrigin) {
      return next(new ProviderError(403, "This origin is not allowed to use the student API."));
    }
    if (studentApi && requestOrigin === frontendOrigin && frontendOrigin) {
      response.set({
        "Access-Control-Allow-Origin": frontendOrigin,
        "Access-Control-Allow-Credentials": "true"
      });
      response.vary("Origin");
      if (request.method === "OPTIONS") {
        response.set({
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type"
        });
        return response.sendStatus(204);
      }
    }
    if (request.method === "POST" && requestOrigin && requestOrigin !== origin.origin &&
      !(studentApi && requestOrigin === frontendOrigin)) {
      return next(new ProviderError(403, "Submit this request from the identity provider."));
    }
    if (request.method === "OPTIONS" && studentApi) {
      return next(new ProviderError(403, "This origin is not allowed to use the student API."));
    }
    next();
  });
  app.use("/assets", express.static(join(__dirname, "public"), { index: false, cacheControl: false }));
  app.use(express.json({ limit: "32kb" }), express.urlencoded({ extended: false, limit: "32kb", parameterLimit: 8 }));

  function studentWallet(request: Request) {
    return store.session("student", cookieToken(request, studentCookie))?.actor;
  }

  function requireStudent(request: Request) {
    const wallet = studentWallet(request);
    if (!wallet) throw new ProviderError(401, "Connect your wallet first.");
    return wallet;
  }

  function requireProposals() {
    if (!proposals) throw new ProviderError(503, "The DAO contracts are unavailable.");
    return proposals;
  }

  function requireReviewerAction(request: Request) {
    const session = store.session("reviewer", cookieToken(request, reviewerCookie));
    if (!session) throw new ProviderError(401, "Sign in as a reviewer first.");
    if (typeof request.body?.csrf !== "string" || !safeEqual(session.csrf, request.body.csrf)) {
      throw new ProviderError(403, "Reload the review form and try again.");
    }
    return session.actor;
  }

  function reviewById(id: string, owner?: string) {
    const review = store.getReview(id);
    if (!review || (owner && review.wallet !== owner)) throw new ProviderError(404, "Review not found.");
    return review;
  }

  app.get("/", (_request, response) => response.redirect(303, "/reviewer"));

  app.get("/api/student", async (request, response) => {
    const wallet = requireStudent(request);
    const year = await issuer.currentYear();
    const reviews = store.studentReviews(wallet);
    response.json({
      wallet,
      yearId: year.id,
      membership: await issuer.membershipStatus(wallet, year.id),
      reviews: reviews.map(review => ({
        ...publicReview(review),
        studentName: review.studentName
      }))
    });
  });

  app.post("/api/student/join-transaction", async (request, response) => {
    const wallet = requireStudent(request);
    const year = await issuer.currentYear();
    const review = store.studentReviews(wallet).find(entry => entry.yearId === year.id && entry.status === "approved");
    if (!review) throw new ProviderError(403, "Complete student verification for the current academic year first.");
    response.json(await issuer.joinTransaction(review, request.body, usernameHandle(request.body?.usernameHandle)));
  });

  app.get("/api/student/proposals", async (request, response) => {
    response.json(await requireProposals().list(studentWallet(request)));
  });

  app.get("/api/student/dao", async (request, response) => {
    response.json(await requireProposals().currentState(studentWallet(request)));
  });

  app.get("/api/student/members", async (_request, response) => {
    response.json(await requireProposals().members());
  });

  app.post("/api/student/member-transaction", async (request, response) => {
    const wallet = requireStudent(request);
    const chain = requireProposals();
    switch (request.body?.action) {
      case "leave":
        return response.json(await chain.leaveTransaction(wallet));
      case "kick": {
        const target = request.body?.target;
        if (typeof target !== "string" || !isAddress(target) || getAddress(target) === ZeroAddress) {
          throw new ProviderError(400, "Select a valid member wallet to remove.");
        }
        if (getAddress(target) === wallet) throw new ProviderError(400, "You cannot start a removal vote against your own wallet.");
        return response.json(await chain.kickTransaction(wallet, getAddress(target)));
      }
      default:
        throw new ProviderError(400, "Select a membership action.");
    }
  });

  app.get("/api/student/transactions", async (_request, response) => {
    response.json(await requireProposals().transactions());
  });

  app.post("/api/student/fund-transaction", async (request, response) => {
    const from = request.body?.wallet;
    if (typeof from !== "string" || !isAddress(from) || getAddress(from) === ZeroAddress) {
      throw new ProviderError(400, "Connect a valid wallet to fund the treasury.");
    }
    const amount = request.body?.amount;
    if (typeof amount !== "string" || !/^\d{1,60}(?:\.\d{1,18})?$/.test(amount)) {
      throw new ProviderError(400, "Enter a valid funding amount in ETH.");
    }
    const value = parseEther(amount);
    if (value === 0n || value > MaxUint256) {
      throw new ProviderError(400, "Funding amount must be greater than zero and fit in uint256.");
    }
    response.json(await requireProposals().fundTransaction(getAddress(from), value));
  });

  app.get("/api/student/proposals/:id", async (request, response) => {
    const id = proposalId(request.params.id);
    const wallet = studentWallet(request);
    const chain = requireProposals();
    const proposal = await chain.get(id, wallet);
    response.json(proposal);
  });

  app.get("/api/student/votes/:id/proof-data", async (request, response) => {
    response.json(await requireProposals().voteProofData(voteId(request.params.id)));
  });

  app.post("/api/student/vote-transaction", async (request, response) => {
    const id = voteId(request.body?.voteId);
    const choice = request.body?.choice;
    if (typeof choice !== "number" || !Number.isInteger(choice) || choice < 1 || choice > 3) {
      throw new ProviderError(400, "Choose Yes, No, or Abstain.");
    }
    const proof = semaphoreProof(request.body?.proof, id, choice);
    response.status(202).json(await requireProposals().relayVote(id, choice, proof));
  });

  app.post("/api/student/finalize-vote", async (request, response) => {
    const id = voteId(request.body?.voteId);
    response.status(202).json(await requireProposals().relayFinalizeVote(id));
  });

  app.post("/api/student/extend-vote", async (request, response) => {
    const id = voteId(request.body?.voteId);
    response.status(202).json(await requireProposals().relayExtendVote(id));
  });

  app.post("/api/student/proposal-transaction", async (request, response) => {
    const wallet = requireStudent(request);
    const chain = requireProposals();
    const { action } = request.body ?? {};
    switch (action) {
      case "submit": {
        const title = requiredText(request.body.title, "Proposal title", 128);
        if (Buffer.byteLength(title, "utf8") > 128) {
          throw new ProviderError(400, "Proposal title must be at most 128 bytes.");
        }
        const cid = requiredText(request.body.cid, "IPFS CID", 128);
        const commitment = request.body.commitment;
        if (typeof commitment !== "string" || !/^0x[0-9a-f]{64}$/i.test(commitment) || BigInt(commitment) === 0n) {
          throw new ProviderError(400, "Upload a proposal document with a valid content commitment.");
        }
        const { phases } = request.body;
        if (!Array.isArray(phases) || phases.length === 0 || phases.length > 10) {
          throw new ProviderError(400, "Enter between one and ten phases.");
        }
        const phaseInputs = phases.map((phase: unknown) => {
          if (!phase || typeof phase !== "object") throw new ProviderError(400, "Enter valid phase details.");
          const input = phase as Record<string, unknown>;
          const deadline = input.deadline;
          if (!Number.isSafeInteger(deadline) || (deadline as number) <= 0) {
            throw new ProviderError(400, "Choose a valid deadline for each phase.");
          }
          if (typeof input.budget !== "string" || !/^\d{1,60}(?:\.\d{1,18})?$/.test(input.budget)) {
            throw new ProviderError(400, "Enter a valid budget for each phase.");
          }
          const assignees = input.assignees;
          if (!Array.isArray(assignees) || assignees.length === 0 || assignees.some(address =>
            typeof address !== "string" || !isAddress(address) || getAddress(address) === ZeroAddress
          )) {
            throw new ProviderError(400, "Add at least one valid wallet address to each phase.");
          }
          const phaseBudget = parseEther(input.budget);
          if (phaseBudget === 0n || phaseBudget > MaxUint256) {
            throw new ProviderError(400, "Each phase budget must be greater than zero and fit in uint256.");
          }
          return {
            description: requiredText(input.description, "Phase description", 200),
            deadline: deadline as number,
            budget: phaseBudget,
            assignees: assignees.map(getAddress)
          };
        });
        return response.json(await chain.transaction(wallet, title, cid, commitment, phaseInputs));
      }
      case "continue-phase": {
        const id = proposalId(request.body.proposalId);
        const phaseId = request.body.phaseId;
        if (typeof phaseId !== "number" || !Number.isSafeInteger(phaseId) || phaseId < 0 || phaseId >= 10) {
          throw new ProviderError(400, "Select a valid proposal phase.");
        }
        return response.json(await chain.phaseContinuationTransaction(wallet, id, phaseId));
      }
      case "withdraw-phase": {
        const id = proposalId(request.body.proposalId);
        const phaseId = request.body.phaseId;
        if (typeof phaseId !== "number" || !Number.isSafeInteger(phaseId) || phaseId < 0 || phaseId >= 10) {
          throw new ProviderError(400, "Select a valid proposal phase.");
        }
        const amount = request.body.amount;
        if (typeof amount !== "string" || !/^\d{1,60}(?:\.\d{1,18})?$/.test(amount)) {
          throw new ProviderError(400, "Enter a valid withdrawal amount in ETH.");
        }
        const value = parseEther(amount);
        if (value === 0n || value > MaxUint256) {
          throw new ProviderError(400, "Withdrawal amount must be greater than zero and fit in uint256.");
        }
        return response.json(await chain.phaseWithdrawalTransaction(wallet, id, phaseId, value));
      }
      default:
        throw new ProviderError(400, "Select a proposal action.");
    }
  });

  app.post("/api/student/challenges", (request, response) => {
    const wallet: unknown = request.body?.wallet;
    if (typeof wallet !== "string" || !isAddress(wallet) || getAddress(wallet) === ZeroAddress) {
      throw new ProviderError(400, "Enter a valid wallet address.");
    }
    response.status(201).json(store.createChallenge(getAddress(wallet), origin.origin));
  });

  app.post("/api/student/sessions", (request, response) => {
    const id = requiredText(request.body?.challengeId, "Challenge ID", 36);
    const signature = requiredText(request.body?.signature, "Wallet signature", 132);
    const challenge = store.challenge(id);
    if (!challenge) throw new ProviderError(401, "Request a new wallet challenge.");
    let signer: string;
    try {
      signer = verifyMessage(challenge.message, signature);
    } catch {
      throw new ProviderError(401, "The wallet signature is invalid.");
    }
    if (signer !== challenge.wallet) throw new ProviderError(401, "Sign with the wallet named in the challenge.");
    const token = store.startStudentSession(id, signer);
    store.endSession("student", cookieToken(request, studentCookie));
    response.cookie(studentCookie, token, { ...cookieOptions, maxAge: SESSION_DURATION_MS }).sendStatus(204);
  });

  app.post("/api/student/logout", (request, response) => {
    store.endSession("student", cookieToken(request, studentCookie));
    response.clearCookie(studentCookie, cookieOptions).sendStatus(204);
  });

  app.post("/api/student/reviews", async (request, response) => {
    const wallet = requireStudent(request);
    const studentName = requiredText(request.body?.studentName, "Student name", 64);
    const evidence = requiredText(request.body?.evidence, "Evidence", 4000);
    const input = requiredText(request.body?.subjectCommitment, "Public Semaphore commitment", 77);
    if (!/^\d+$/.test(input) || BigInt(input) === 0n || BigInt(input) >= SEMAPHORE_FIELD_SIZE) {
      throw new ProviderError(400, "Enter a valid public Semaphore commitment in decimal form.");
    }
    const year = await issuer.currentYear();
    if (request.body.yearId !== undefined && request.body.yearId !== year.id) {
      throw new ProviderError(409, "The academic year has changed. Reload the page before submitting.");
    }
    const review = store.submit(wallet, year.id, { studentName, evidence, subjectCommitment: BigInt(input).toString() });
    response.status(review.revision === 1 ? 201 : 200).json({
      reviewId: review.id, status: review.status, yearId: year.id, revision: review.revision
    });
  });

  app.get("/api/student/reviews/:id", (request, response) => {
    const review = reviewById(request.params.id, requireStudent(request));
    response.json(publicReview(review));
  });

  app.get("/api/student/reviews/:id/attestation", async (request, response) => {
    const review = reviewById(request.params.id, requireStudent(request));
    const payload = await issuer.deliver(review);
    response.attachment(`attestation-year-${review.yearId}.json`).json(payload);
  });

  app.get("/reviewer/login", (_request, response) => response.send(reviewerLoginPage()));
  app.post("/reviewer/login", (request, response) => {
    const { username, password } = request.body ?? {};
    if (username !== options.reviewerUsername || typeof password !== "string" ||
      !safeEqual(password, options.reviewerPassword)) {
      return response.status(401).send(reviewerLoginPage("Check your username and password."));
    }
    store.endSession("reviewer", cookieToken(request, reviewerCookie));
    const token = store.startSession("reviewer", username);
    response.cookie(reviewerCookie, token, { ...reviewerCookieOptions, maxAge: SESSION_DURATION_MS }).redirect(303, "/reviewer");
  });

  app.post("/reviewer/logout", (request, response) => {
    requireReviewerAction(request);
    store.endSession("reviewer", cookieToken(request, reviewerCookie));
    response.clearCookie(reviewerCookie, reviewerCookieOptions).redirect(303, "/reviewer/login");
  });

  app.get("/reviewer", (request, response) => {
    const session = store.session("reviewer", cookieToken(request, reviewerCookie));
    if (!session) return response.redirect(303, "/reviewer/login");
    const requested = request.query.status;
    const status = requested === "approved" || requested === "rejected" ? requested : "pending";
    response.send(reviewerQueuePage(store.queue(status), status, session.csrf));
  });

  app.get("/reviewer/reviews/:id", (request, response) => {
    const session = store.session("reviewer", cookieToken(request, reviewerCookie));
    if (!session) return response.redirect(303, "/reviewer/login");
    const review = reviewById(request.params.id);
    let notice;
    if (request.query.saved === "decision" && review.status !== "pending") notice = "Decision recorded.";
    if (request.query.saved === "attestation" && review.attestation) notice = "Attestation available to the student.";
    response.send(reviewerDetailPage(review, store.revisions(review.id), store.audit(review.id), session.csrf, notice));
  });

  app.post("/reviewer/reviews/:id/decision", (request, response) => {
    const actor = requireReviewerAction(request);
    const review = reviewById(request.params.id);
    const { decision, revision } = request.body;
    if (decision !== "approved" && decision !== "rejected") throw new ProviderError(400, "Select a decision.");
    if (typeof revision !== "string" || !/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
      throw new ProviderError(400, "Reload the review before submitting a decision.");
    }
    store.decide(review, Number(revision), decision, actor, requiredText(request.body.reason, "Decision reason", 1000));
    response.redirect(303, `/reviewer/reviews/${review.id}?saved=decision`);
  });

  app.post("/reviewer/reviews/:id/issue", async (request, response) => {
    const actor = requireReviewerAction(request);
    const review = reviewById(request.params.id);
    const credential = await issuer.issue(review);
    const payload = JSON.stringify(credential);
    if (payload !== review.attestation) store.recordIssuance(review, payload, credential.attestation.nonce, actor);
    response.redirect(303, `/reviewer/reviews/${review.id}?saved=attestation`);
  });

  app.use((_request, _response, next) => next(new ProviderError(404, "Page not found.")));
  app.use((error: unknown, request: Request, response: Response, _next: NextFunction) => {
    let status = 500;
    let message = "The identity provider could not complete this request.";
    if (error instanceof ProviderError) {
      status = error.status;
      message = error.message;
    } else if (error && typeof error === "object" && "status" in error) {
      if (error.status === 400) {
        status = 400;
        message = "The request body is invalid.";
      } else if (error.status === 413) {
        status = 413;
        message = "The request is too large.";
      }
    }
    if (status === 500) console.error("Identity provider request failed.");
    if (request.path.startsWith("/api/")) return response.status(status).json({ error: message });
    const reviewPath = /^\/reviewer\/reviews\/[a-f0-9-]{36}/.exec(request.path)?.[0];
    response.status(status).send(errorPage(message, reviewPath));
  });
  return app;
}
