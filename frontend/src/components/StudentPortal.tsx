"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { getAddress, toBeHex } from "ethers";
import {
  errorMessage,
  getProviderJson,
  getWallet,
  postProvider,
  postProviderJson,
  ProviderApiError,
  providerRequest,
  type DaoState,
  type PreparedTransaction,
  type StudentState
} from "@/lib/provider-api";
import { deriveWalletIdentity } from "@/lib/voting";
import { sendMemberTransaction } from "@/lib/proposal-transactions";

interface Challenge {
  challengeId: string;
  message: string;
}

function bytesToHex(value: string) {
  return `0x${Array.from(new TextEncoder().encode(value), byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

export default function StudentPortal() {
  const [student, setStudent] = useState<StudentState | null>();
  const [dao, setDao] = useState<DaoState>();
  const [usernameHandle, setUsernameHandle] = useState("");
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [pendingJoin, setPendingJoin] = useState(false);
  const [pendingMembershipAction, setPendingMembershipAction] = useState(false);

  const refresh = useCallback(async () => {
    let current: StudentState | null;
    try {
      current = await getProviderJson<StudentState>("/api/student");
    } catch (error) {
      if (error instanceof ProviderApiError && error.status === 401) {
        current = null;
      } else {
        throw error;
      }
    }
    setStudent(current);
    let daoError: string | undefined;
    try {
      setDao(await getProviderJson<DaoState>("/api/student/dao"));
    } catch (error) {
      setDao(undefined);
      daoError = errorMessage(error);
      setFeedback(daoError);
    }
    return daoError;
  }, []);

  useEffect(() => {
    refresh().catch(error => {
      setStudent(null);
      setFeedback(errorMessage(error));
    });
  }, [refresh]);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setFeedback("");
    try {
      await action();
    } catch (error) {
      setFeedback(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  async function connectWallet() {
    const wallet = getWallet();
    const accounts = await wallet.request({ method: "eth_requestAccounts" });
    if (!Array.isArray(accounts) || typeof accounts[0] !== "string") {
      throw new Error("Choose an account in your wallet.");
    }
    const address = accounts[0];
    const { challengeId, message } = await postProviderJson<Challenge>(
      "/api/student/challenges",
      { wallet: address }
    );
    const signature = await wallet.request({
      method: "personal_sign",
      params: [bytesToHex(message), address]
    });
    if (typeof signature !== "string") throw new Error("The wallet did not return a signature.");
    await postProvider("/api/student/sessions", { challengeId, signature });
    await refresh();
    window.dispatchEvent(new Event("student-session-changed"));
  }

  async function logout() {
    await postProvider("/api/student/logout", {});
    await refresh();
    window.dispatchEvent(new Event("student-session-changed"));
  }

  async function submitEvidence(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!student) return;
    await run(async () => {
      const values = new FormData(form);
      setFeedback("Sign the fixed identity message in your wallet to calculate the public commitment...");
      const identity = await deriveWalletIdentity(student.wallet);
      await postProviderJson("/api/student/reviews", {
        yearId: student?.yearId,
        studentName: values.get("studentName"),
        evidence: values.get("evidence"),
        subjectCommitment: identity.commitment.toString()
      });
      const refreshError = await refresh();
      setFeedback(refreshError
        ? `Evidence submitted, but status could not be refreshed: ${refreshError}`
        : "Evidence submitted for review.");
    });
  }

  async function joinDao(reviewId: string, handle: string) {
    const credential = await (await providerRequest(
      `/api/student/reviews/${encodeURIComponent(reviewId)}/attestation`
    )).json();
    const { transaction, chainId } = await postProviderJson<PreparedTransaction>(
      "/api/student/join-transaction",
      { ...credential, usernameHandle: handle }
    );
    const wallet = getWallet();
    const network = await wallet.request({ method: "eth_chainId" });
    if (typeof network !== "string" || BigInt(network) !== BigInt(chainId)) {
      throw new Error("Switch your wallet to the DAO’s configured network.");
    }
    const accounts = await wallet.request({ method: "eth_requestAccounts" });
    if (!Array.isArray(accounts) || !accounts.some(account =>
      typeof account === "string" && account.toLowerCase() === transaction.from.toLowerCase()
    )) {
      throw new Error(`Allow this site to use your verification wallet (${transaction.from}) in your wallet extension.`);
    }
    setFeedback("Confirm your DAO membership in your wallet.");
    const hash = await wallet.request({ method: "eth_sendTransaction", params: [transaction] });
    if (typeof hash !== "string") throw new Error("The wallet did not return a transaction hash.");
    setFeedback("Waiting for membership confirmation...");
    for (let attempt = 0; attempt < 45; attempt++) {
      let receipt: unknown;
      try {
        receipt = await wallet.request({ method: "eth_getTransactionReceipt", params: [hash] });
      } catch {
        receipt = null;
      }
      if (receipt && typeof receipt === "object" && "status" in receipt) {
        if (typeof receipt.status !== "string" || BigInt(receipt.status) !== BigInt(1)) {
          throw new Error("The join transaction failed. Refresh to check your membership.");
        }
        const refreshError = await refresh();
        window.dispatchEvent(new Event("student-session-changed"));
        setFeedback(refreshError
          ? `Membership was confirmed, but account details could not be refreshed: ${refreshError}`
          : "DAO membership is active.");
        return;
      }
      await new Promise(resolve => window.setTimeout(resolve, 2000));
    }
    setPendingJoin(true);
    setFeedback(`Membership transaction ${hash} is still pending. Check your wallet before trying again.`);
  }

  async function leaveDao() {
    if (!window.confirm("Leave the DAO for this academic year? You will not be able to rejoin until the next year.")) return;
    await run(async () => {
      const result = await sendMemberTransaction({ action: "leave" }, setFeedback);
      if (!result.confirmed) {
        setPendingMembershipAction(true);
        setFeedback(`Leave transaction ${result.hash} is still pending. Check your wallet before trying again.`);
        return;
      }
      const refreshError = await refresh();
      window.dispatchEvent(new Event("student-session-changed"));
      setFeedback(refreshError
        ? `You left the DAO, but account details could not be refreshed: ${refreshError}`
        : "You left the DAO for this academic year.");
    });
  }

  useEffect(() => {
    const wallet = window.ethereum;
    const onAccountsChanged = (accounts: unknown) => {
      if (student && (!Array.isArray(accounts) || !accounts.some(account =>
        typeof account === "string" && account.toLowerCase() === student.wallet.toLowerCase()
      ))) {
        void run(logout);
      }
    };
    wallet?.on?.("accountsChanged", onAccountsChanged);
    return () => wallet?.removeListener?.("accountsChanged", onAccountsChanged);
  }, [student, busy]);

  if (student === undefined) {
    return <p role="status">Checking your sign-in...</p>;
  }
  const currentReview = student?.reviews.find(review => review.yearId === student.yearId);
  const activeKickVote = student && dao?.votes.find(vote =>
    vote.action === "kick" && vote.status === "open" &&
    getAddress(toBeHex(BigInt(vote.actionData), 20)) === getAddress(student.wallet)
  );
  const cooldownActive = Boolean(dao?.membership?.kickCooldownUntil &&
    dao.membership.kickCooldownUntil * 1000 > Date.now());

  return (
    <>
      <div className="page-heading">
        <h1>Account</h1>
      </div>
      <p className="feedback" role="status" aria-live="polite">{feedback}</p>
      {!student ? (
        <section className="panel narrow">
          <h2 id="sign-in">Sign in or join the club</h2>
          <p>Already have a DAO account? Connect the wallet you used to join. If you’re new, you can verify your student status after signing in.</p>
          <p>Signing a message proves you control this wallet and uses no gas.</p>
          <button type="button" disabled={busy} onClick={() => void run(connectWallet)}>Connect and sign</button>
        </section>
      ) : (
        <>
          <details className="wallet wallet-details">
            <summary>Wallet details</summary>
            <code>{student.wallet}</code>
          </details>
          <section className="panel">
            <h2>Membership</h2>
            <p>{student.membership === 1 ? "DAO membership is active." : student.membership === 0 ? "You are not yet a DAO member." : student.membership === 2 ? "You left the DAO this academic year; rejoining is blocked." : student.membership === 3 ? "Your membership was removed this academic year." : "DAO membership status is unavailable."}</p>
            {student.membership === 1 && <button className="secondary" type="button" disabled={busy || pendingMembershipAction} onClick={() => void leaveDao()}>
              {pendingMembershipAction ? "Leave transaction pending" : "Leave DAO"}
            </button>}
            {dao?.membership && dao.membership.status !== 0 && (
              <dl className="proposal-facts">
                <div><dt>Username</dt><dd>{dao.membership.usernameHandle ?? "Member (legacy handle)"}</dd></div>
                <div><dt>Membership effective period</dt><dd>{dao.membership.joinedAt ? `${new Date(dao.membership.joinedAt * 1000).toISOString().slice(0, 10)} – ${dao.membership.leftAt ? new Date(dao.membership.leftAt * 1000).toISOString().slice(0, 10) : "Present"}` : "Not joined"}</dd></div>
                <div><dt>Kick vote</dt><dd>{activeKickVote ? <a href={`/proposals#vote-${activeKickVote.id}`}>Active vote #{activeKickVote.id}</a> : "No active kick vote"}</dd></div>
                <div><dt>Kick cooldown</dt><dd>{cooldownActive && dao.membership.kickCooldownUntil ? `Until ${new Date(dao.membership.kickCooldownUntil * 1000).toISOString().replace("T", " ").slice(0, 16)} UTC` : "None"}</dd></div>
              </dl>
            )}
            {student.membership === 1 && <p><a href="/proposals">View DAO proposals</a></p>}
            {student.membership === 0 && student.reviews.some(review =>
              review.yearId === student.yearId && review.status === "approved" && review.attestationIssued
            ) && (
                <form className="join-form" onSubmit={event => {
                  event.preventDefault();
                const review = student.reviews.find(entry =>
                  entry.yearId === student.yearId && entry.status === "approved" && entry.attestationIssued
                );
                  if (review) void run(() => joinDao(review.reviewId, usernameHandle));
                }}>
                  <label>Choose a public username
                    <input value={usernameHandle} onChange={event => setUsernameHandle(event.target.value)} required minLength={1} maxLength={31} pattern="[A-Za-z0-9][A-Za-z0-9_-]*" />
                  </label>
                  <p className="meta">This handle appears in the public member list. Choose 1–31 letters, numbers, hyphens, or underscores. Your student name and verification evidence are not public.</p>
                  <button type="submit" disabled={busy || pendingJoin || !usernameHandle.trim()}>{pendingJoin ? "Membership transaction pending" : "Join DAO"}</button>
                </form>
            )}
          </section>
          {(!currentReview || currentReview.status === "pending") && (
            <section className="panel">
              <h2>Verify student identity</h2>
              <p>Your name and evidence are only used by the identity reviewer and are not shown on public club pages.</p>
              <form onSubmit={submitEvidence}>
                <label>Student name
                  <input name="studentName" required maxLength={64} autoComplete="name" />
                </label>
                <label>Enrollment evidence
                  <textarea name="evidence" required maxLength={4000} rows={5} />
                </label>
                <p className="meta">Submitting asks your wallet to sign the identity message. The public commitment is calculated and sent with your review; the private identity is re-derived when needed and is not stored or uploaded.</p>
                <button type="submit" disabled={busy}>{currentReview ? "Save revision" : "Submit for review"}</button>
              </form>
            </section>
          )}
          <section className="panel">
            <div className="page-heading">
              <h2>Identity review status</h2>
              <button className="secondary" type="button" disabled={busy} onClick={() => void run(async () => { await refresh(); })}>Refresh status</button>
            </div>
            {student.reviews.length === 0 ? <p>No reviews yet.</p> : (
              <ul className="review-list">
                {student.reviews.map(review => (
                  <li key={review.reviewId}>
                    <div className="review-row">
                      <strong>{review.studentName ?? "Name unavailable (legacy record)"}</strong>
                      <span className={`status ${review.status}`}>{review.status}</span>
                    </div>
                    <p className="meta">Year {review.yearId} · Revision {review.revision}</p>
                    {review.attestationIssued && (
                      <button className="secondary" type="button" disabled={busy} onClick={() => void run(async () => {
                        const response = await providerRequest(`/api/student/reviews/${encodeURIComponent(review.reviewId)}/attestation`);
                        const url = URL.createObjectURL(await response.blob());
                        const link = document.createElement("a");
                        link.href = url;
                        link.download = `attestation-year-${review.yearId}.json`;
                        link.click();
                        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                      })}>Download attestation</button>
                    )}
                    {review.status === "approved" && !review.attestationIssued && (
                      <p>Approved; waiting for the reviewer to issue your attestation.</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </>
  );
}
